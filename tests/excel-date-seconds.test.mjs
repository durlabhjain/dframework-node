// Run with: node --test tests/excel-date-seconds.test.mjs
// Excel rounds a date cell to the nearest second while the grid and CSV truncate, so a time
// ending .5 or later exported one second ahead of the row on screen (#75734).
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import fs from 'fs';
import ExcelJS from 'exceljs';
import { toExcel } from '../lib/reports.mjs';

test('xlsx date and dateTime cells drop milliseconds; other values are unchanged', async () => {
    const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-seconds-')), 'out.xlsx');
    const source = new Date('2026-12-08T08:54:45.577Z');
    const rows = [
        { CreatedOn: source, StartDate: '2026-12-08T23:59:59.999', Subject: 'Daily Open Alert' },
        { CreatedOn: null, StartDate: null, Subject: null }
    ];
    const columns = {
        CreatedOn: { title: 'Created On', valueType: 'dateTime' },
        StartDate: { title: 'Start Date', valueType: 'date' },
        Subject: { title: 'Subject' }
    };
    try {
        await toExcel({ title: 'Dates', rows, columns, filePath, exportColumns: true });
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);
        const sheet = workbook.worksheets[0];
        assert.equal(sheet.getCell('A2').value.toISOString(), '2026-12-08T08:54:45.000Z');
        assert.equal(sheet.getCell('B2').value.getUTCMilliseconds(), 0);
        assert.equal(sheet.getCell('C2').value, 'Daily Open Alert');
        assert.equal(sheet.getCell('A3').value, null);
        // The caller's row is not mutated.
        assert.equal(source.getUTCMilliseconds(), 577);
    } finally {
        fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
});

// The export transform writes '' for a null date; shifting '' to the user's timezone made an
// Invalid Date, saved as <v>NaN</v>, and Excel reported the whole workbook as corrupt (#78169).
test('xlsx empty-string date cells stay blank, localized or not', async () => {
    const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-empty-date-')), 'out.xlsx');
    const columns = {
        LastRunOn: { title: 'Last Run', valueType: 'dateTime', localize: true },
        StartDate: { title: 'Start Date', valueType: 'date' }
    };
    try {
        await toExcel({ title: 'Dates', rows: [{ LastRunOn: '', StartDate: '' }], columns, filePath, exportColumns: true, userTimezone: 'Asia/Kolkata' });
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);
        const sheet = workbook.worksheets[0];
        assert.equal(sheet.getCell('A2').value, null);
        assert.equal(sheet.getCell('B2').value, null);
    } finally {
        fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
});
