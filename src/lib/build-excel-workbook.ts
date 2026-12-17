import * as XLSX from "xlsx-js-style";
import {
  EXPORT_DAY_ORDER,
  EXPORT_SUMMARY_SHEET_NAME,
  EXCEL_WAITLIST_ORIGIN_COL,
  SCHEDULE_ALLIANCE_COL,
  SCHEDULE_SPEEDUP_COL,
  SUMMARY_SHEET_COLUMNS,
  allianceTotal,
  exportDayLabel,
  isSummaryNumber,
  scheduleUsesSummaryColumns,
  summarizeScheduleByAlliance,
  summaryCell,
  summaryRowsUseOwnDayColumns,
  type AllianceSpeedupTotals,
  type ExcelDaySheetData,
  type ExcelExportData,
  type SummarySheetColumn,
} from "./export-grid";

/** Light green (연두색) fill for header row and slot grid columns */
const HEADER_FILL = { fgColor: { rgb: "C6EFCE" } };
const HEADER_FONT = { bold: true };
const THOUSANDS_FORMAT = "#,##0";
/** Name + speedup of applicants who left that day's speedup blank */
const MISSING_SPEEDUP_FONT_COLOR = { rgb: "FF0000" };
const MISSING_SPEEDUP_HEADERS = {
  id: "Player ID",
  red: ["Player Name", "Speedup (days)"],
};
// v2 Monday footer (Tuesday-only applicants)
const FOOTER_MISSING_SPEEDUP_HEADERS = {
  id: "player_id",
  red: ["name", "speedup_tue", "combined"],
};

const SLOT_GRID_COLUMN_HEADERS = ["Day", "Slot start (UTC)"];
const NUMERIC_COMMA_HEADERS = [
  "Speedup (days)",
  // v2 Monday footer table
  "speedup_mon",
  "speedup_tue",
];

function applyHeaderRowStyle(
  ws: XLSX.WorkSheet,
  headerRow: number,
  startCol: number,
  endCol: number
) {
  for (let c = startCol; c <= endCol; c++) {
    const addr = XLSX.utils.encode_cell({ r: headerRow, c });
    if (!ws[addr]) continue;
    ws[addr].s = {
      fill: HEADER_FILL,
      font: HEADER_FONT,
      alignment: { vertical: "center", wrapText: true },
    };
  }
}

function findColumnIndicesInRange(
  ws: XLSX.WorkSheet,
  headerRow: number,
  startCol: number,
  endCol: number,
  headers: string[]
): number[] {
  const indices: number[] = [];
  for (let c = startCol; c <= endCol; c++) {
    const addr = XLSX.utils.encode_cell({ r: headerRow, c });
    const header = ws[addr]?.v;
    if (typeof header === "string" && headers.includes(header)) {
      indices.push(c);
    }
  }
  return indices;
}

/** Day / Slot start data rows share the same green fill as the header (schedule block only). */
function applySlotGridColumnStyle(
  ws: XLSX.WorkSheet,
  headerRow: number,
  startCol: number,
  endCol: number,
  lastDataRow: number
) {
  const columnIndices = findColumnIndicesInRange(
    ws,
    headerRow,
    startCol,
    endCol,
    SLOT_GRID_COLUMN_HEADERS
  );
  if (columnIndices.length === 0) return;

  for (let r = headerRow + 1; r <= lastDataRow; r++) {
    for (const c of columnIndices) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) continue;
      ws[addr].s = {
        ...(ws[addr].s ?? {}),
        fill: HEADER_FILL,
      };
    }
  }
}

/** Apply Excel thousands format to numeric columns (keeps values as numbers). */
function applyThousandsNumberFormat(
  ws: XLSX.WorkSheet,
  headerRow: number,
  startCol: number,
  endCol: number,
  lastDataRow: number,
  headers: string[]
) {
  const columnIndices = findColumnIndicesInRange(
    ws,
    headerRow,
    startCol,
    endCol,
    headers
  );
  if (columnIndices.length === 0) return;

  for (let r = headerRow + 1; r <= lastDataRow; r++) {
    for (const c of columnIndices) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr];
      if (!cell || typeof cell.v !== "number") continue;
      cell.z = THOUSANDS_FORMAT;
    }
  }
}

/** Red font on `headers.red` cells of rows whose `headers.id` is in `playerIds`. */
function applyMissingSpeedupStyle(
  ws: XLSX.WorkSheet,
  headerRow: number,
  startCol: number,
  endCol: number,
  lastDataRow: number,
  headers: { id: string; red: string[] },
  playerIds: number[] | undefined
) {
  if (!playerIds?.length) return;
  const ids = new Set(playerIds);
  const [idCol] = findColumnIndicesInRange(ws, headerRow, startCol, endCol, [
    headers.id,
  ]);
  if (idCol == null) return;
  const redCols = findColumnIndicesInRange(
    ws,
    headerRow,
    startCol,
    endCol,
    headers.red
  );

  for (let r = headerRow + 1; r <= lastDataRow; r++) {
    const id = ws[XLSX.utils.encode_cell({ r, c: idCol })]?.v;
    if (!ids.has(Number(id))) continue;
    for (const c of redCols) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) continue;
      ws[addr].s = {
        ...(ws[addr].s ?? {}),
        font: { ...(ws[addr].s?.font ?? {}), color: MISSING_SPEEDUP_FONT_COLOR },
      };
    }
  }
}

function buildDaySheet({
  schedule,
  waitlist,
  footer,
  missingSpeedupPlayerIds,
}: ExcelDaySheetData): XLSX.WorkSheet {
  const ws = XLSX.utils.json_to_sheet(schedule);

  const scheduleEndCol = 8; // A–I (Status)
  const scheduleLastRow = schedule.length; // header row 0 + data
  applyHeaderRowStyle(ws, 0, 0, scheduleEndCol);
  applySlotGridColumnStyle(ws, 0, 0, scheduleEndCol, scheduleLastRow);
  applyThousandsNumberFormat(
    ws,
    0,
    0,
    scheduleEndCol,
    scheduleLastRow,
    NUMERIC_COMMA_HEADERS
  );
  applyMissingSpeedupStyle(
    ws,
    0,
    0,
    scheduleEndCol,
    scheduleLastRow,
    MISSING_SPEEDUP_HEADERS,
    missingSpeedupPlayerIds
  );

  if (waitlist.length > 0) {
    XLSX.utils.sheet_add_json(ws, waitlist, {
      origin: { r: 0, c: EXCEL_WAITLIST_ORIGIN_COL },
      skipHeader: false,
    });
    const waitlistEndCol = EXCEL_WAITLIST_ORIGIN_COL + 5; // K–P (incl. Preferred time)
    const waitlistLastRow = waitlist.length;
    applyHeaderRowStyle(ws, 0, EXCEL_WAITLIST_ORIGIN_COL, waitlistEndCol);
    applyThousandsNumberFormat(
      ws,
      0,
      EXCEL_WAITLIST_ORIGIN_COL,
      waitlistEndCol,
      waitlistLastRow,
      NUMERIC_COMMA_HEADERS
    );
    applyMissingSpeedupStyle(
      ws,
      0,
      EXCEL_WAITLIST_ORIGIN_COL,
      waitlistEndCol,
      waitlistLastRow,
      MISSING_SPEEDUP_HEADERS,
      missingSpeedupPlayerIds
    );
  }

  if (footer) {
    // One blank row below the taller of schedule / waitlist, then title + table
    const titleRow = Math.max(schedule.length, waitlist.length) + 2;
    XLSX.utils.sheet_add_aoa(ws, [[footer.title]], {
      origin: { r: titleRow, c: 0 },
    });
    ws[XLSX.utils.encode_cell({ r: titleRow, c: 0 })].s = { font: HEADER_FONT };

    if (footer.rows.length > 0) {
      const headerRow = titleRow + 1;
      XLSX.utils.sheet_add_json(ws, footer.rows, {
        origin: { r: headerRow, c: 0 },
      });
      const footerEndCol = Object.keys(footer.rows[0]).length - 1;
      applyHeaderRowStyle(ws, headerRow, 0, footerEndCol);
      applyThousandsNumberFormat(
        ws,
        headerRow,
        0,
        footerEndCol,
        headerRow + footer.rows.length,
        NUMERIC_COMMA_HEADERS
      );
      applyMissingSpeedupStyle(
        ws,
        headerRow,
        0,
        footerEndCol,
        headerRow + footer.rows.length,
        FOOTER_MISSING_SPEEDUP_HEADERS,
        footer.missingSpeedupPlayerIds
      );
    }
  }

  // Excel column-width dialog value (not character width). E = Player Name, F = Player ID.
  const cols: XLSX.ColInfo[] = ws["!cols"] ?? [];
  cols[4] = { width: 15 };
  cols[5] = { width: 15 };
  ws["!cols"] = cols;

  return ws;
}

function staticSummarySheet(
  rows: ExcelExportData["summary"]
): XLSX.WorkSheet {
  const ws = XLSX.utils.json_to_sheet(rows);
  if (ws["!ref"]) {
    const range = XLSX.utils.decode_range(ws["!ref"]);
    applyHeaderRowStyle(ws, range.s.r, range.s.c, range.e.c);
  }
  return ws;
}

function daySheetHeaderOk(ws: XLSX.WorkSheet): boolean {
  const alliance = ws[XLSX.utils.encode_cell({ r: 0, c: SCHEDULE_ALLIANCE_COL })]?.v;
  const speedup = ws[XLSX.utils.encode_cell({ r: 0, c: SCHEDULE_SPEEDUP_COL })]?.v;
  return alliance === "Alliance" && speedup === "Speedup (days)";
}

function sheetRange(sheet: string, col: string, lastRow: number): string {
  return `${sheet}!$${col}$2:$${col}$${lastRow}`;
}

/** Monday cell may be "mon+tue=combined"; the first term is Monday's own speedup. */
function firstTermSpeedupFormula(
  sheet: string,
  lastRow: number,
  summaryRow: number
): string {
  const alliance = sheetRange(sheet, "G", lastRow);
  const speedup = sheetRange(sheet, "H", lastRow);
  return `SUMPRODUCT((${alliance}=$A${summaryRow})*("0"&TRIM(LEFT(SUBSTITUTE(${speedup}&"+","+",REPT(" ",30)),30))))`;
}

function summaryFormulasReady(
  data: ExcelExportData,
  daySheets: Map<string, XLSX.WorkSheet>
): boolean {
  if (!summaryRowsUseOwnDayColumns(data.summary)) return false;
  const body = data.summary;
  const last = body[body.length - 1];
  if (last?.Alliance !== "Total") return false;
  if (
    body.slice(0, -1).some(
      (row) =>
        typeof row.Alliance !== "string" ||
        row.Alliance === "" ||
        row.Alliance === "Total"
    )
  ) {
    return false;
  }
  for (const row of body) {
    for (const header of SUMMARY_SHEET_COLUMNS) {
      if (header === "Alliance") continue;
      if (!isSummaryNumber(summaryCell(row, header))) return false;
    }
  }
  return EXPORT_DAY_ORDER.every((day) => {
    const name = exportDayLabel(day);
    const sheet = data.days[name];
    const ws = daySheets.get(name);
    return (
      sheet != null &&
      ws != null &&
      daySheetHeaderOk(ws) &&
      scheduleUsesSummaryColumns(sheet.schedule)
    );
  });
}

function setFormulaCell(
  ws: XLSX.WorkSheet,
  row: number,
  col: number,
  formula: string,
  value: number
) {
  ws[XLSX.utils.encode_cell({ r: row, c: col })] = {
    t: "n",
    v: value,
    f: formula,
    z: THOUSANDS_FORMAT,
  };
}

/**
 * Replace Summary numbers with formulas over day1/day2/day4 slot rows.
 * Returns null when the sheet shape is not the one these formulas assume.
 */
function formulaSummarySheet(
  data: ExcelExportData,
  daySheets: Map<string, XLSX.WorkSheet>
): XLSX.WorkSheet | null {
  if (!summaryFormulasReady(data, daySheets)) return null;

  const totalsByDay = new Map<string, AllianceSpeedupTotals>();
  const lastRowByDay = new Map<string, number>();
  for (const day of EXPORT_DAY_ORDER) {
    const name = exportDayLabel(day);
    const schedule = data.days[name].schedule;
    const totals = summarizeScheduleByAlliance(
      schedule,
      name === "day1" ? "first-term" : "numeric"
    );
    if (!totals) return null;
    totalsByDay.set(name, totals);
    lastRowByDay.set(name, schedule.length + 1);
  }

  const alliances = data.summary.slice(0, -1);
  const cached = alliances.map((row) => {
    const alliance = String(row.Alliance);
    const values = {} as Record<Exclude<SummarySheetColumn, "Alliance">, number>;
    let players = 0;
    let speedup = 0;
    for (const dayName of ["day1", "day2", "day4"] as const) {
      const totals = totalsByDay.get(dayName)!;
      const dayPlayers = allianceTotal(totals, alliance, "players");
      const daySpeedup = allianceTotal(totals, alliance, "speedup");
      values[`${dayName} Players`] = dayPlayers;
      values[`${dayName} Speedup`] = daySpeedup;
      players += dayPlayers;
      speedup += daySpeedup;
    }
    values["Total Players"] = players;
    values["Total Speedup"] = speedup;
    return values;
  });

  const canonical = data.summary.map((row) => {
    const out: Record<string, string | number> = {};
    for (const header of SUMMARY_SHEET_COLUMNS) {
      out[header] = summaryCell(row, header) ?? "";
    }
    return out;
  });
  const ws = XLSX.utils.json_to_sheet(canonical);

  const playerCols = [
    ["day1", "B"],
    ["day2", "D"],
    ["day4", "F"],
  ] as const;
  const speedupCols = [
    ["day1", "C"],
    ["day2", "E"],
    ["day4", "G"],
  ] as const;

  cached.forEach((values, i) => {
    const row = i + 1;
    const excelRow = i + 2;
    for (const [dayName, col] of playerCols) {
      const last = lastRowByDay.get(dayName)!;
      setFormulaCell(
        ws,
        row,
        XLSX.utils.decode_col(col),
        `COUNTIF(${sheetRange(dayName, "G", last)},$A${excelRow})`,
        values[`${dayName} Players`]
      );
    }
    for (const [dayName, col] of speedupCols) {
      const last = lastRowByDay.get(dayName)!;
      const formula =
        dayName === "day1"
          ? firstTermSpeedupFormula(dayName, last, excelRow)
          : `SUMIF(${sheetRange(dayName, "G", last)},$A${excelRow},${sheetRange(dayName, "H", last)})`;
      setFormulaCell(
        ws,
        row,
        XLSX.utils.decode_col(col),
        formula,
        values[`${dayName} Speedup`]
      );
    }
    setFormulaCell(
      ws,
      row,
      XLSX.utils.decode_col("H"),
      `B${excelRow}+D${excelRow}+F${excelRow}`,
      values["Total Players"]
    );
    setFormulaCell(
      ws,
      row,
      XLSX.utils.decode_col("I"),
      `C${excelRow}+E${excelRow}+G${excelRow}`,
      values["Total Speedup"]
    );
  });

  const totalRow = cached.length + 1;
  const sumEnd = cached.length + 1;
  for (let c = 1; c < SUMMARY_SHEET_COLUMNS.length; c++) {
    const col = XLSX.utils.encode_col(c);
    const value = cached.reduce(
      (sum, row) => sum + row[SUMMARY_SHEET_COLUMNS[c] as Exclude<SummarySheetColumn, "Alliance">],
      0
    );
    setFormulaCell(ws, totalRow, c, `SUM(${col}2:${col}${sumEnd})`, value);
  }

  applyHeaderRowStyle(ws, 0, 0, SUMMARY_SHEET_COLUMNS.length - 1);
  return ws;
}

export function buildStyledExcelWorkbook(data: ExcelExportData): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const daySheets = new Map<string, XLSX.WorkSheet>();

  for (const [sheetName, day] of Object.entries(data.days)) {
    const name = sheetName.slice(0, 31);
    const ws = buildDaySheet(day);
    daySheets.set(name, ws);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }

  const summaryWs =
    formulaSummarySheet(data, daySheets) ?? staticSummarySheet(data.summary);
  XLSX.utils.book_append_sheet(
    wb,
    summaryWs,
    EXPORT_SUMMARY_SHEET_NAME.slice(0, 31)
  );

  // Excel keeps formula caches until something marks them dirty. Ask it to
  // recalculate on open so a day-sheet edit made outside Excel is picked up.
  const book = wb as XLSX.WorkBook & {
    Workbook?: { CalcPr?: { fullCalcOnLoad?: boolean } };
  };
  book.Workbook = {
    ...(book.Workbook ?? {}),
    CalcPr: { ...(book.Workbook?.CalcPr ?? {}), fullCalcOnLoad: true },
  };

  return XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
}
