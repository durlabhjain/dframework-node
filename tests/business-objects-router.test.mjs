/**
 * Tests for the dynamic business-object router: unknown or malformed names (scanner probes such as
 * /api/.git/config) must reach the error handler as a 404 with a fixed message, never a 500 that
 * echoes the requested name. Registered names must still resolve.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import BusinessBaseObjectsRouter from '../lib/business/business-objects.mjs';

const fakeRouter = () => {
    const uses = [];
    return {
        uses,
        use: (...args) => uses.push(args),
        get: () => { }, post: () => { }, put: () => { }, delete: () => { }
    };
};

const router = fakeRouter();
new BusinessBaseObjectsRouter(router, { RouterProbeItem: { tableName: 'RouterProbeItem' } });
const [path, resolveBusinessObject] = router.uses[0];

const run = (businessObjectName) => {
    const req = { params: { businessObjectName } };
    let nextArg = 'not called';
    resolveBusinessObject(req, {}, (arg) => { nextArg = arg; });
    return { req, nextArg };
};

test('first middleware resolves the business object name', () => {
    assert.equal(path, '/:businessObjectName');
});

for (const name of ['.git', '..', '.env', 'a:b', 'x>y', '%2e%2e', 'NoSuchObject', '']) {
    test(`"${name}" returns 404 without echoing the name`, () => {
        const { req, nextArg } = run(name);
        assert.ok(nextArg instanceof Error);
        assert.equal(nextArg.status, 404);
        assert.equal(nextArg.message, 'Not found.');
        assert.equal(req.businessObject, undefined);
    });
}

test('registered names resolve case-insensitively, ignoring hyphens', () => {
    const { req, nextArg } = run('router-probe-item');
    assert.equal(nextArg, undefined);
    assert.ok(req.businessObject);
});
