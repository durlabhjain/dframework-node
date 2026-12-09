import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pino from 'pino';
import { runWithLogContext, getLogContext, createLogContextMixin } from '../lib/log-context.mjs';
import createHttpLogger from '../lib/middleware/http-logger.mjs';

// A module-level logger, like an app's shared logger that never sees the request.
const capture = (mixin) => {
    const lines = [];
    const logger = pino({ level: 'info', mixin: createLogContextMixin(mixin) }, { write: line => lines.push(JSON.parse(line)) });
    return { logger, lines };
};

test('adds the context fields to lines logged inside it, including after awaits', async () => {
    const { logger, lines } = capture();
    await runWithLogContext({ Username: 'bob', Role: 'Admin, Viewer' }, async () => {
        logger.error('sync');
        await new Promise(resolve => setTimeout(resolve, 5));
        logger.error('after await');
    });
    logger.error('outside');
    assert.deepEqual(lines.map(l => [l.msg, l.Username, l.Role]), [
        ['sync', 'bob', 'Admin, Viewer'],
        ['after await', 'bob', 'Admin, Viewer'],
        ['outside', undefined, undefined],
    ]);
});

test('skips empty values and keeps fields passed to the log call', () => {
    const { logger, lines } = capture();
    runWithLogContext({ Username: 'bob', Role: '', Market: null, Scope: undefined }, () => {
        logger.error({ Username: 'explicit' }, 'call wins');
    });
    assert.equal(lines[0].Username, 'explicit');
    assert.ok(!('Role' in lines[0]) && !('Market' in lines[0]) && !('Scope' in lines[0]));
});

test('combines with a configured mixin and leaves no context outside a run', () => {
    const { logger, lines } = capture(() => ({ app: 'playbook' }));
    runWithLogContext({ Role: 'Admin' }, () => logger.info('in'));
    logger.info('out');
    assert.equal(lines[0].app, 'playbook');
    assert.equal(lines[0].Role, 'Admin');
    assert.equal(lines[1].app, 'playbook');
    assert.ok(!('Role' in lines[1]));
    assert.equal(getLogContext(), undefined);
});

test('the http-logger completion line gets the context of the request it ran in', async () => {
    const { logger, lines } = capture();
    const middleware = createHttpLogger({ logger });
    const server = http.createServer((req, res) =>
        runWithLogContext({ Role: 'Admin' }, () => middleware(req, res, () => setTimeout(() => res.end('ok'), 5))));
    await new Promise(resolve => server.listen(0, resolve));
    try {
        await (await fetch(`http://127.0.0.1:${server.address().port}/x`)).arrayBuffer();
        await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
    const completed = lines.find(l => l.res);
    assert.ok(completed, 'request completion line was logged');
    assert.equal(completed.Role, 'Admin');
});
