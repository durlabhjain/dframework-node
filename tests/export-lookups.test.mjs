import test from 'node:test';
import assert from 'node:assert/strict';
import responseTransformer from '../lib/middleware/response-transformer.mjs';

// The column slice a grid sends when exporting: a lookup-backed code column, a plain text column
// that happens to be called Priority, and a column type only the application understands.
const exportColumns = {
    FrequencyType: { field: 'FrequencyType', headerName: 'Recurrence Period', type: 'singleSelect', lookup: 'SurveyFrequency', width: 150 },
    Priority: { field: 'Priority', headerName: 'Priority', type: 'singleSelect', lookup: 'Priority', width: 100 },
    DefinedDays: { field: 'DefinedDays', headerName: 'Defined Days', type: 'dayRadio', width: 220 }
};

const lookups = {
    SurveyFrequency: [{ label: 'At every visit', value: 'V' }, { label: 'Once per week', value: 'W' }],
    Priority: [{ label: 'High', value: 1 }, { label: 'Medium', value: 2 }, { label: 'Low', value: 3 }]
};

const exportRow = async (result) => {
    const res = { set() { return this; }, json(value) { this.out = value; }, send(value) { this.out = value; }, status() { return this; } };
    await responseTransformer({ path: '/fixture' }, res, () => { });
    await res.transform({ success: true, ...result }, { responseType: 'json' });
    return res.out[0];
};

test('a lookup-backed column exports the label the request resolved, converted once', async () => {
    const row = await exportRow({
        data: [{ FrequencyType: 'V', Priority: 3, DefinedDays: '1000001' }],
        exportColumns,
        lookups
    });
    assert.equal(row['Recurrence Period'], 'At every visit');
    assert.equal(row['Priority'], 'Low');
});

test('a column the lookups do not cover keeps its own value', async () => {
    const row = await exportRow({
        data: [{ FrequencyType: 'Every other Tuesday', Priority: 'Medium' }],
        exportColumns: {
            FrequencyType: { field: 'FrequencyType', headerName: 'Recurrence Period', type: 'string', width: 150 },
            Priority: { field: 'Priority', headerName: 'Priority', type: 'string', width: 100 }
        }
    });
    assert.equal(row['Recurrence Period'], 'Every other Tuesday');
    assert.equal(row['Priority'], 'Medium');
});

test("a caller's formatter handles a column type this library does not know", async () => {
    const seen = [];
    const row = await exportRow({
        data: [{ DefinedDays: '1000001' }],
        exportColumns: { DefinedDays: exportColumns.DefinedDays },
        valueFormatters: {
            dayRadio: (value, context) => {
                seen.push(context.field);
                return value === '1000001' ? 'Sun, Sat' : value;
            }
        }
    });
    assert.equal(row['Defined Days'], 'Sun, Sat');
    assert.deepEqual(seen, ['DefinedDays']);
});

test('a column type with no formatter is exported as it came', async () => {
    const row = await exportRow({ data: [{ DefinedDays: '1000001' }], exportColumns: { DefinedDays: exportColumns.DefinedDays } });
    assert.equal(row['Defined Days'], '1000001');
});

test('a built-in type keeps its own formatting', async () => {
    const row = await exportRow({
        data: [{ Count: '42' }],
        exportColumns: { Count: { field: 'Count', headerName: 'Count', type: 'number', width: 80 } },
        valueFormatters: { number: () => 'hijacked' }
    });
    assert.equal(row['Count'], 42);
});

test('a built-in type is never handed to a caller formatter, even when the built-in leaves it as is', async () => {
    const row = await exportRow({
        data: [{ Count: 'n/a' }],
        exportColumns: { Count: { field: 'Count', headerName: 'Count', type: 'number', isParsable: false, width: 80 } },
        valueFormatters: { number: () => 'hijacked' }
    });
    assert.equal(row['Count'], 'n/a');
});

test('a column type naming an inherited property resolves no formatter', async () => {
    for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        const row = await exportRow({
            data: [{ Value: 'kept' }],
            exportColumns: { Value: { field: 'Value', headerName: 'Value', type, width: 80 } },
            valueFormatters: { dayRadio: () => 'never' }
        });
        assert.equal(row['Value'], 'kept', `column type ${type}`);
    }
});

test('formatters never reach the response body', async () => {
    const res = { set() { return this; }, json(value) { this.out = value; }, send(value) { this.out = value; }, status() { return this; } };
    await responseTransformer({ path: '/fixture' }, res, () => { });
    await res.transform({ success: true, data: [{ Id: 1 }], recordCount: 1, valueFormatters: { dayRadio: () => 'x' } }, { responseType: 'json' });
    assert.deepEqual(Object.keys(res.out), ['data', 'recordCount']);
});
