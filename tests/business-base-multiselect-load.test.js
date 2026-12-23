import test from 'node:test';
import assert from 'node:assert/strict';
import { BusinessBase } from '../lib/business/business-base.mjs';

// A view can already return the joined ids as a string while the child rows return numbers.
async function load({ viewValue, childIds, dataFormat }) {
    const entity = new BusinessBase();
    Object.assign(entity, { keyField: 'JobId', multiSelectColumns: { ItemIds: { table: 'JobItem', column: 'ItemId', dataFormat } } });
    entity.getSelectStatement = () => 'SELECT * FROM vwJob';
    entity.createWhere = async () => ({});
    entity.getDatabaseAdapter = () => ({
        createRequest: () => ({}),
        addParameters: ({ query }) => query,
        runQuery: async () => ({ recordsets: [[{ ItemIds: viewValue }]] }),
        query: async () => childIds.map(ItemId => ({ columnName: 'ItemIds', ItemId }))
    });
    return (await entity.load({ id: 3 })).ItemIds;
}

test('multi-select load does not repeat ids already returned by the view', async () => {
    assert.equal(await load({ viewValue: '1108,1142', childIds: [1108, 1142] }), '1108, 1142');
});

test('multi-select load keeps child values and their type when the view has none', async () => {
    assert.deepEqual(await load({ viewValue: undefined, childIds: [1108, 1142], dataFormat: 'array' }), [1108, 1142]);
});
