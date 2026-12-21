import assert from 'assert';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { migrateDatabase } from './database-migrations';
import * as XLSX from '@e965/xlsx';
import { replaceFppModels, parseModelWorkbook, ModelImportError, MAX_IMPORT_ROWS, type ModelImportRow } from '../lib/model-import';

function print(msg: string) {
  console.log('[test-model-import] ' + msg);
}

const tmp = path.resolve('tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, 'test-model-import-'));
const db = new Database(path.join(dir, 'test.db'));
migrateDatabase(db);

const names = () => (db.prepare('SELECT model_name FROM fpp_models ORDER BY id').all() as { model_name: string }[]).map((r) => r.model_name);
const row = (rowNumber: number, values: Record<string, unknown>): ModelImportRow => ({ rowNumber, values });

db.prepare("INSERT INTO fpp_models (model_name) VALUES ('Old roof'), ('Old tree')").run();

print('Test 1: good rows replace what was there');
const result = replaceFppModels(db, [
  row(2, { 'Model Name': 'Mega tree', 'String Count': 16, 'Controller Name': 'F16V4' }),
  row(3, { 'Model Name': 'Arches', 'Channel Count': 300 }),
]);
assert.deepStrictEqual(result, { imported: 2 });
assert.deepStrictEqual(names(), ['Mega tree', 'Arches']);
const tree = db.prepare("SELECT string_count, controller_name FROM fpp_models WHERE model_name = 'Mega tree'").get() as { string_count: number; controller_name: string };
assert.deepStrictEqual(tree, { string_count: 16, controller_name: 'F16V4' }, 'columns are mapped from the sheet headers');

print('Test 2: one bad row cancels the import and the old models stay');
const before = names();
assert.throws(
  () => replaceFppModels(db, [
    row(2, { 'Model Name': 'Fine' }),
    row(3, { 'Model Name': 'Broken', 'Est Current (Amps)': { formula: 'A1*2', result: 4 } }), // an object cell can't be stored
    row(4, { 'Model Name': 'Also fine' }),
  ]),
  (error: unknown) => {
    assert.ok(error instanceof ModelImportError);
    assert.ok(error.problems.length === 1 && /^Row 3:/.test(error.problems[0]), `names the spreadsheet row: ${error.problems.join('; ')}`);
    assert.match(error.message, /existing models kept/i);
    return true;
  }
);
assert.deepStrictEqual(names(), before, 'nothing was deleted or added');

print('Test 3: a sheet with no Model Name column is rejected before anything is deleted');
assert.throws(
  () => replaceFppModels(db, [row(2, { 'Display As': 'x' }), row(3, { Description: 'y' })]),
  (error: unknown) => error instanceof ModelImportError && /Model Name/.test(error.message)
);
assert.deepStrictEqual(names(), before);

print('Test 4: a row with a blank name keeps today\'s "Unknown" name');
replaceFppModels(db, [row(2, { 'Model Name': 'Real' }), row(3, { 'Display As': 'Nameless' })]);
assert.deepStrictEqual(names(), ['Real', 'Unknown']);

print('Test 5: several bad rows are all reported, in order, and capped');
const many = Array.from({ length: 12 }, (_, i) => row(i + 2, { 'Model Name': `M${i}`, 'Light Count': { bad: true } }));
assert.throws(
  () => replaceFppModels(db, many),
  (error: unknown) => {
    assert.ok(error instanceof ModelImportError);
    assert.ok(error.problems[0].startsWith('Row 2:') && error.problems[1].startsWith('Row 3:'));
    assert.ok(error.problems.length <= 5, 'only the first few are shown');
    return true;
  }
);
assert.deepStrictEqual(names(), ['Real', 'Unknown']);

print('Test 6: the route uses the helper instead of deleting first');
const route = fs.readFileSync(path.join(process.cwd(), 'app', 'api', 'models', 'import', 'route.ts'), 'utf-8');
assert.ok(route.includes('replaceFppModels('), 'the route calls replaceFppModels');
assert.ok(!route.includes('DELETE FROM fpp_models'), 'the route no longer deletes on its own');
assert.ok(route.includes('parseModelWorkbook('), 'the route reads the sheet with parseModelWorkbook');
assert.ok(!route.includes('exceljs'), 'exceljs is gone');

// Real spreadsheet files, written with the same library the import reads them with
const book = (sheets: Record<string, unknown[][]>, bookType: 'xlsx' | 'biff8' = 'xlsx'): Buffer => {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(workbook, { type: 'buffer', bookType }) as Buffer;
};
const HEADER = ['Model Name', 'String Count', 'Controller Name'];

print('Test 7: the first row names the columns; numbers stay numbers; empty cells are left out');
assert.deepStrictEqual(
  parseModelWorkbook(book({ Models: [HEADER, ['Mega tree', 16, 'F16V4'], ['Arches', null, 'F16V4']] })),
  [
    { rowNumber: 2, values: { 'Model Name': 'Mega tree', 'String Count': 16, 'Controller Name': 'F16V4' } },
    { rowNumber: 3, values: { 'Model Name': 'Arches', 'Controller Name': 'F16V4' } },
  ]
);

print('Test 8: a blank row is skipped, and the next row keeps its real spreadsheet row number');
assert.deepStrictEqual(
  parseModelWorkbook(book({ Models: [HEADER, ['Tree', 1, 'A'], [], ['Roof', 2, 'B']] })).map((r) => [r.rowNumber, r.values['Model Name']]),
  [[2, 'Tree'], [4, 'Roof']]
);

print('Test 9: blank rows above the header are skipped too');
assert.deepStrictEqual(
  parseModelWorkbook(book({ Models: [[], [], HEADER, ['Tree', 1, 'A']] })).map((r) => [r.rowNumber, r.values['Model Name']]),
  [[4, 'Tree']]
);

print('Test 10: only the first sheet is read');
assert.deepStrictEqual(
  parseModelWorkbook(book({ First: [HEADER, ['Mine', 1, 'A']], Second: [HEADER, ['Not mine', 2, 'B']] })).map((r) => r.values['Model Name']),
  ['Mine']
);

print('Test 11: a header-only or empty sheet gives no rows');
assert.deepStrictEqual(parseModelWorkbook(book({ Models: [HEADER] })), []);
assert.deepStrictEqual(parseModelWorkbook(book({ Models: [] })), []);

print('Test 12: columns without a header are ignored');
assert.deepStrictEqual(
  parseModelWorkbook(book({ Models: [['Model Name', null, 'Controller Name'], ['Tree', 'stray', 'A']] })).map((r) => r.values),
  [{ 'Model Name': 'Tree', 'Controller Name': 'A' }]
);

print('Test 13: an old .xls file is read too');
assert.deepStrictEqual(
  parseModelWorkbook(book({ Models: [HEADER, ['Old tree', 8, 'F4']] }, 'biff8')).map((r) => r.values),
  [{ 'Model Name': 'Old tree', 'String Count': 8, 'Controller Name': 'F4' }]
);

print('Test 14: a formula gives its last value, and a cell with an error is left out');
{
  const sheet = XLSX.utils.aoa_to_sheet([HEADER, ['Tree', 2, 'A']]);
  sheet.B2 = { t: 'n', v: 4, f: '2*2' };
  sheet.C2 = { t: 'e', v: 0x07 };
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Models');
  const rows = parseModelWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
  assert.deepStrictEqual(rows.map((r) => r.values), [{ 'Model Name': 'Tree', 'String Count': 4 }]);
}

print('Test 15: anything that is not an Excel file is refused, even text SheetJS could read');
for (const [label, bytes] of [
  ['CSV text', Buffer.from('Model Name,String Count\nTree,3\n')],
  ['random bytes', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])],
  ['empty', Buffer.alloc(0)],
  ['a broken zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('this is not really a spreadsheet')])],
] as const) {
  assert.throws(() => parseModelWorkbook(bytes), (error: unknown) => error instanceof ModelImportError && /Excel file/.test(error.message), label);
}

print('Test 16: more than the allowed number of rows is refused');
{
  const big: unknown[][] = [HEADER];
  for (let i = 0; i < MAX_IMPORT_ROWS + 1; i++) big.push([`M${i}`, 1, 'A']);
  assert.throws(() => parseModelWorkbook(book({ Models: big })), (error: unknown) => error instanceof ModelImportError && /past row/.test(error.message));
  big.pop();
  assert.strictEqual(parseModelWorkbook(book({ Models: big })).length, MAX_IMPORT_ROWS, 'exactly the limit is accepted');
}

print('Test 16b: a long sheet is refused, never cut short (blank rows count towards the cut-off)');
{
  const spaced: unknown[][] = [HEADER];
  for (let i = 0; i < MAX_IMPORT_ROWS; i++) spaced.push([`M${i}`, 1, 'A'], []); // 20,001 rows, 10,000 of them models
  assert.throws(() => parseModelWorkbook(book({ Models: spaced })), (error: unknown) => error instanceof ModelImportError && /past row/.test(error.message), 'blank rows between models');
  const lowHeader: unknown[][] = [[], [], HEADER];
  for (let i = 0; i < MAX_IMPORT_ROWS; i++) lowHeader.push([`M${i}`, 1, 'A']); // ends on row 10,003
  assert.throws(() => parseModelWorkbook(book({ Models: lowHeader }, 'biff8')), (error: unknown) => error instanceof ModelImportError, 'the header lower down, .xls');
  assert.throws(() => parseModelWorkbook(book({ Models: lowHeader })), (error: unknown) => error instanceof ModelImportError, 'the header lower down, .xlsx');
  const fits: unknown[][] = [HEADER];
  for (let i = 0; i < MAX_IMPORT_ROWS / 2; i++) fits.push([`M${i}`, 1, 'A'], []); // ends on row 10,001
  assert.strictEqual(parseModelWorkbook(book({ Models: fits })).length, MAX_IMPORT_ROWS / 2, 'a long sheet that fits is read in full');
}

print('Test 16c: a small sheet that stretches far down (formatted empty rows) is refused with a message that says what to do');
{
  const sheet = XLSX.utils.aoa_to_sheet([HEADER, ['Tree', 1, 'A']]);
  sheet.A15000 = { t: 's', v: '' }; // what a border or fill far below the data leaves behind
  sheet['!ref'] = 'A1:C15000';
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Models');
  for (const bookType of ['xlsx', 'biff8'] as const) {
    assert.throws(
      () => parseModelWorkbook(XLSX.write(workbook, { type: 'buffer', bookType }) as Buffer),
      (error: unknown) => error instanceof ModelImportError && /Delete the unused rows/.test(error.message),
      bookType
    );
  }
}

print('Test 17: a real file goes all the way into the models table');
replaceFppModels(db, parseModelWorkbook(book({ Models: [HEADER, ['Mega tree', 16, 'F16V4'], ['Arches', 4, 'F4']] })));
assert.deepStrictEqual(names(), ['Mega tree', 'Arches']);

db.close();
print('All tests passed');
