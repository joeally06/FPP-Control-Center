import type Database from 'better-sqlite3';
import * as XLSX from '@e965/xlsx';

/** One data row of the uploaded sheet: its real spreadsheet row number and its cells by column header */
export interface ModelImportRow {
  rowNumber: number;
  values: Record<string, unknown>;
}

/** The import was refused and nothing changed; `problems` says why, in plain words */
export class ModelImportError extends Error {
  constructor(public readonly problems: string[], message: string) {
    super(message);
    this.name = 'ModelImportError';
  }
}

const MAX_PROBLEMS_SHOWN = 5;

/** Largest upload the import reads, and the most model rows it accepts (a show has hundreds, not thousands) */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 10_000;

/** Every .xlsx is a zip file and every old .xls is an OLE2 file; anything else is not a spreadsheet (SheetJS would read it as text) */
function looksLikeSpreadsheet(bytes: Uint8Array): boolean {
  const zip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  const ole2 = bytes.length > 8 && [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((byte, index) => bytes[index] === byte);
  return zip || ole2;
}

/**
 * Read the first sheet of an uploaded Excel file: its first row names the columns, every later row with at
 * least one filled cell becomes a row keyed by those names, with its real spreadsheet row number.
 * Formulas give their last calculated value; cells with an error are left out.
 */
export function parseModelWorkbook(data: ArrayBuffer | Uint8Array): ModelImportRow[] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const notExcel = () => new ModelImportError(['Not an Excel file'], 'The file could not be read as an Excel file (.xlsx or .xls).');
  if (!looksLikeSpreadsheet(bytes)) throw notExcel();

  let sheet: XLSX.WorkSheet | undefined;
  try {
    const workbook = XLSX.read(bytes, {
      type: 'array',
      sheets: 0, // only the first sheet is parsed
      sheetRows: MAX_IMPORT_ROWS + 2, // the header row, the most rows allowed, and one more to notice there are too many
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
    });
    sheet = workbook.Sheets[workbook.SheetNames[0]];
  } catch {
    throw notExcel();
  }
  if (!sheet || !sheet['!ref']) return [];

  const tooManyRows = () => new ModelImportError(
    [`Past row ${MAX_IMPORT_ROWS + 1}`],
    `Import cancelled, existing models kept. The sheet goes past row ${MAX_IMPORT_ROWS + 1} (blank and formatted rows count too) and the import reads up to ${MAX_IMPORT_ROWS} models. Delete the unused rows below the models and try again.`
  );
  const range = XLSX.utils.decode_range(sheet['!ref']);
  // SheetJS stops reading after sheetRows rows counted from row 1 (blank rows included). Reading only the start of a long sheet
  // would replace every model with a shortened list, so refuse any sheet that reaches that point. Where it ends comes from the rows
  // that were kept and, when it cut the rest off, from !fullref (an .xlsx then reports the kept rows only in !ref).
  // (A sheet whose last row is row MAX_IMPORT_ROWS + 1 is read in full: the header plus the most models allowed.)
  const fullRef = sheet['!fullref'];
  const lastRow = Math.max(range.e.r, fullRef ? XLSX.utils.decode_range(fullRef).e.r : -1);
  if (lastRow >= MAX_IMPORT_ROWS + 1) throw tooManyRows();
  const cellsOfRow = (rowIndex: number): [number, unknown][] => {
    const cells: [number, unknown][] = [];
    for (let column = range.s.c; column <= range.e.c; column++) {
      const cell = sheet[XLSX.utils.encode_cell({ r: rowIndex, c: column })];
      if (cell && cell.t !== 'e' && cell.v !== undefined && cell.v !== null) cells.push([column, cell.v]);
    }
    return cells;
  };

  const headers: string[] = [];
  let headerRow = -1;
  const rows: ModelImportRow[] = [];
  for (let rowIndex = range.s.r; rowIndex <= range.e.r; rowIndex++) {
    const cells = cellsOfRow(rowIndex);
    if (cells.length === 0) continue;
    if (headerRow === -1) {
      headerRow = rowIndex;
      for (const [column, value] of cells) headers[column] = String(value || '');
      continue;
    }
    const values: Record<string, unknown> = {};
    for (const [column, value] of cells) {
      const header = headers[column];
      if (header) values[header] = value;
    }
    if (Object.keys(values).length > 0) rows.push({ rowNumber: rowIndex + 1, values });
    if (rows.length > MAX_IMPORT_ROWS) throw tooManyRows();
  }
  return rows;
}

/**
 * Replace every model with the rows of an uploaded sheet, all or nothing: if any row can't be stored,
 * the old models stay exactly as they were.
 */
export function replaceFppModels(db: Database.Database, rows: ModelImportRow[]): { imported: number } {
  if (!rows.some((row) => 'Model Name' in row.values)) {
    throw new ModelImportError(
      ['No "Model Name" column found'],
      'Import cancelled, existing models kept. The sheet has no "Model Name" column (or it is empty); is this the model export?'
    );
  }

  const insertModel = db.prepare(`
    INSERT INTO fpp_models (
      model_name, display_as, description, string_type, string_count,
      node_count, light_count, channels_per_node, channel_count,
      start_channel, start_channel_no, end_channel_no, universe_start_channel,
      controller_name, controller_type, controller_ip, controller_ports,
      protocol, universe_id, universe_channel, controller_channel,
      connection_protocol, connection_attributes, est_current_amps,
      buffer_dimensions
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // One transaction: throwing from inside it undoes the delete and every insert
  const replaceAll = db.transaction((): number => {
    db.prepare('DELETE FROM fpp_models').run();

    const problems: string[] = [];
    let imported = 0;
    for (const { rowNumber, values: row } of rows) {
      try {
        insertModel.run(
          row['Model Name'] || 'Unknown',
          row['Display As'],
          row['Description'],
          row['String Type'],
          row['String Count'],
          row['Node Count'],
          row['Light Count'],
          row['Channels Per Node'],
          row['Channel Count'],
          row['Start Channel'],
          row['Start Channel No'],
          row['End Channel No'],
          row['#Universe(or id):Start Channel'],
          row['Controller Name'],
          row['Controller Type'],
          row['IP'],
          row['Controller Ports'],
          row['Protocol'],
          row['Universe/Id'],
          row['Universe Channel'],
          row['Controller Channel'],
          row['Connection Protocol'],
          row['Connection Attributes'],
          row['Est Current (Amps)'],
          row['Default Buffer W x H']
        );
        imported++;
      } catch (error) {
        problems.push(`Row ${rowNumber}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (problems.length > 0) {
      const shown = problems.slice(0, MAX_PROBLEMS_SHOWN);
      const more = problems.length - shown.length;
      throw new ModelImportError(
        shown,
        `Import cancelled, existing models kept. ${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`
      );
    }
    return imported;
  });

  return { imported: replaceAll() };
}
