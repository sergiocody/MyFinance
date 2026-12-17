import Papa from "papaparse";

export const SPREADSHEET_EXTENSIONS = [".xls", ".xlsx", ".xlsm", ".ods"];

export function isSpreadsheetFile(fileName: string) {
  const lower = fileName.toLowerCase();
  return SPREADSHEET_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

const DATE_TEXT = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})(\s.*)?$/;

function isDateCell(value: string) {
  return DATE_TEXT.test(value.trim());
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

/**
 * Bank exports usually start with a title block (bank name, card number, period)
 * before the real table. The header is the last non-empty, date-free row right
 * before the first row containing a date.
 */
function dropPreamble(rows: string[][]) {
  const firstDataRow = rows.findIndex((row) => row.some(isDateCell));
  if (firstDataRow <= 0) return rows;

  for (let i = firstDataRow - 1; i >= 0; i--) {
    const filled = rows[i].filter((cell) => cell.trim().length > 0);
    if (filled.length >= 2 && !rows[i].some(isDateCell)) {
      return rows.slice(i);
    }
  }
  return rows.slice(firstDataRow);
}

/**
 * Converts the first non-empty sheet of an Excel/ODS file (or an HTML table saved
 * as .xls, as some banks do) into CSV text for the regular import pipeline.
 * Dates become YYYY-MM-DD and numbers keep a dot decimal separator.
 */
export async function spreadsheetToCsv(file: File): Promise<string> {
  const XLSX = await import("xlsx");
  // raw: keep text cells (HTML/CSV-based exports) untouched so "03/11/2026" or
  // "-3,50" are not reinterpreted with US conventions.
  const workbook = XLSX.read(await file.arrayBuffer(), { raw: true, cellNF: true });

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet?.["!ref"]) continue;

    const range = XLSX.utils.decode_range(sheet["!ref"]);
    const rows: string[][] = [];

    for (let r = range.s.r; r <= range.e.r; r++) {
      const row: string[] = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = sheet[XLSX.utils.encode_cell({ r, c })];
        if (!cell || cell.v == null) {
          row.push("");
        } else if (cell.v instanceof Date) {
          row.push(`${cell.v.getFullYear()}-${pad(cell.v.getMonth() + 1)}-${pad(cell.v.getDate())}`);
        } else if (cell.t === "n" && cell.z && XLSX.SSF.is_date(cell.z)) {
          row.push(XLSX.SSF.format("yyyy-mm-dd", cell.v));
        } else {
          row.push(String(cell.v).trim());
        }
      }
      if (row.some((value) => value.length > 0)) rows.push(row);
    }

    if (rows.length >= 2) {
      return Papa.unparse(dropPreamble(rows));
    }
  }

  return "";
}
