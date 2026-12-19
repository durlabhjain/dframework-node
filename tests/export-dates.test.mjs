import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import responseTransformer from '../lib/middleware/response-transformer.mjs';

async function render(responseType, userDateTimeFormat) {
    const res = new PassThrough();
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.set = res.status = () => res;
    res.send = res.json = value => { res.out = value; };
    await responseTransformer({ path: '/fixture' }, res, () => {});
    await res.transform({
        success: true, userDateTimeFormat, userDateFormat: 'MM/DD/YYYY', userTimezone: 'Asia/Kolkata',
        data: [{ CreatedOn: '2026-09-23T13:37:55.900Z', DateOnly: '2026-09-23' }],
        exportColumns: {
            CreatedOn: { field: 'CreatedOn', headerName: 'Created On', type: 'dateTime', localize: true, width: 180 },
            DateOnly: { field: 'DateOnly', headerName: 'Date Only', type: 'date', width: 180 }
        }
    }, { responseType });
    if (responseType !== 'xlsx') return res.out;
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(Buffer.concat(chunks));
    return book.worksheets[0];
}

test('grid CSV and JSON keep the preferred date order, clock and localized seconds', async () => {
    const json = await render('json', 'DD.MM.YYYY HH:MM A');
    assert.equal(json[0]['Created On'], '23.09.2026 07:07:55 PM');
    assert.equal(json[0]['Date Only'], '23.09.2026');
    assert.match(await render('csv', 'yyyy-MM-dd HH:mm'), /2026-09-23 19:07:55/);
});

test('grid XLSX keeps a typed timestamp and a separate date-only format', async () => {
    const sheet = await render('xlsx', 'DD.MM.YYYY hh:mm A');
    assert.equal(sheet.getCell('A2').value.toISOString(), '2026-09-23T19:07:55.000Z');
    assert.equal(sheet.getCell('A2').numFmt, 'DD.MM.YYYY hh:mm:ss AM/PM');
    assert.equal(sheet.getCell('B2').numFmt, 'DD.MM.YYYY');
});
