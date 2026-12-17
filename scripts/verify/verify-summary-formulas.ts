/**
 * Recalculate Summary formulas with LibreOffice and compare them to the
 * pre-formula summary still produced by runOfflineAssignment.
 *
 * Writes only results/_test_*.xlsx. Does not touch other results files.
 *
 *   npx tsx scripts/verify/verify-summary-formulas.ts
 */
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import * as XLSX from "xlsx-js-style";
import { firstSpeedupTerm } from "../../src/lib/export-grid";
import { runOfflineAssignment } from "../../src/lib/offline-assignment";
import { parseGoogleFormExcel } from "../../src/lib/parse-google-form-excel";
import type { AssignmentMode } from "../../src/lib/types";

const SOFFICE = "/Applications/LibreOffice.app/Contents/MacOS/soffice";
const INPUT_NAME = "26.11.28 2614 SVS Reservation(응답).xlsx";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RESULTS = join(ROOT, "results");

const SUMMARY_HEADERS = [
  "Alliance",
  "day1 Players",
  "day1 Speedup",
  "day2 Players",
  "day2 Speedup",
  "day4 Players",
  "day4 Speedup",
  "Total Players",
  "Total Speedup",
] as const;

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function inputPath(): string {
  const want = INPUT_NAME.normalize("NFC");
  const hit = readdirSync(RESULTS).find((name) => name.normalize("NFC") === want);
  if (!hit) fail(`응답 파일을 찾지 못했습니다: ${want}`);
  return join(RESULTS, hit);
}

function parseCount(value: string | number | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value === "") {
    fail(`Summary 숫자를 읽지 못했습니다: ${String(value)}`);
  }
  const n = Number(value.replaceAll(",", ""));
  if (!Number.isFinite(n)) fail(`Summary 숫자가 아닙니다: ${value}`);
  return n;
}

function legacyNumber(
  row: Record<string, string | number>,
  header: string
): number {
  if (header === "day1 Speedup") {
    const value = row[header] ?? row["day1 Speedup (v2: mon+tue)"];
    return parseCount(value as string | number | undefined);
  }
  return parseCount(row[header] as string | number | undefined);
}

function sheetRows(path: string, sheet: string): unknown[][] {
  const wb = XLSX.readFile(path, { cellFormula: true });
  const ws = wb.Sheets[sheet];
  if (!ws) fail(`${path} 에 ${sheet} 시트가 없습니다.`);
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true }) as unknown[][];
}

/** LibreOffice keeps cached formula values unless those <v> nodes are removed. */
function workbookWithoutFormulaCache(path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "svs-uncache-"));
  execFileSync("unzip", ["-q", path, "-d", dir]);
  const workbookPath = join(dir, "xl/workbook.xml");
  const workbook = readFileSync(workbookPath, "utf8");
  if (!workbook.includes("<calcPr")) {
    writeFileSync(
      workbookPath,
      workbook.replace(
        "<sheets>",
        '<calcPr calcMode="auto" fullCalcOnLoad="1"/><sheets>'
      )
    );
  }
  for (const name of readdirSync(join(dir, "xl/worksheets"))) {
    const sheetPath = join(dir, "xl/worksheets", name);
    const xml = readFileSync(sheetPath, "utf8").replace(
      /(<f[^>]*>.*?<\/f>)<v>[^<]*<\/v>/g,
      "$1"
    );
    writeFileSync(sheetPath, xml);
  }
  const out = join(dir, "uncached.xlsx");
  execFileSync("zip", ["-qr", out, "."], { cwd: dir });
  return out;
}

function recalculate(path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "svs-summary-"));
  const profile = mkdtempSync(join(tmpdir(), "svs-lo-profile-"));
  execFileSync(
    SOFFICE,
    [
      "--headless",
      "--norestore",
      "--nofirststartwizard",
      `-env:UserInstallation=file://${profile}`,
      "--convert-to",
      "xlsx",
      "--outdir",
      dir,
      workbookWithoutFormulaCache(path),
    ],
    { stdio: "pipe", timeout: 120000 }
  );
  const hit = readdirSync(dir).find((name) => name.endsWith(".xlsx"));
  if (!hit) fail(`LibreOffice 가 결과 파일을 만들지 않았습니다: ${path}`);
  return join(dir, hit);
}

function assertFormulas(path: string) {
  const wb = XLSX.readFile(path, { cellFormula: true });
  const ws = wb.Sheets.Summary;
  if (!ws) fail(`${path}: Summary 시트가 없습니다.`);
  const header = SUMMARY_HEADERS.map((_, c) => ws[XLSX.utils.encode_cell({ r: 0, c })]?.v);
  if (header.join("|") !== SUMMARY_HEADERS.join("|")) {
    fail(`${path}: Summary 헤더가 예상과 다릅니다: ${header.join(", ")}`);
  }
  if (ws[XLSX.utils.encode_cell({ r: 0, c: SUMMARY_HEADERS.length })]?.v != null) {
    fail(`${path}: Summary 에 Note 열이 남아 있습니다.`);
  }
  const day1 = ws[XLSX.utils.encode_cell({ r: 1, c: 2 })]?.f ?? "";
  const day2 = ws[XLSX.utils.encode_cell({ r: 1, c: 4 })]?.f ?? "";
  if (!day1.startsWith("SUMPRODUCT(")) {
    fail(`${path}: day1 Speedup 수식이 없습니다: ${day1}`);
  }
  if (!day2.startsWith("SUMIF(")) {
    fail(`${path}: day2 Speedup 수식이 없습니다: ${day2}`);
  }
}

function summaryTable(path: string): Map<string, Record<string, number>> {
  const rows = sheetRows(path, "Summary");
  const header = (rows[0] ?? []).map((cell) => String(cell ?? ""));
  if (header.join("|") !== SUMMARY_HEADERS.join("|")) {
    fail(`${path}: 재계산 후 Summary 헤더가 바뀌었습니다: ${header.join(", ")}`);
  }
  const table = new Map<string, Record<string, number>>();
  for (const row of rows.slice(1)) {
    if (row.length === 0) continue;
    const alliance = String(row[0] ?? "");
    if (!alliance) continue;
    const record: Record<string, number> = {};
    SUMMARY_HEADERS.slice(1).forEach((name, i) => {
      record[name] = parseCount(row[i + 1] as string | number | undefined);
    });
    table.set(alliance, record);
  }
  return table;
}

function sameSchedule(
  mode: AssignmentMode,
  path: string,
  days: {
    [sheet: string]: { schedule: Record<string, string | number>[] };
  }
) {
  for (const [sheet, day] of Object.entries(days)) {
    const written = sheetRows(path, sheet);
    day.schedule.forEach((expected, index) => {
      const actual = (written[index + 1] ?? []) as unknown[];
      const fields: [number, string][] = [
        [4, "Player Name"],
        [5, "Player ID"],
        [6, "Alliance"],
        [7, "Speedup (days)"],
        [8, "Status"],
      ];
      for (const [col, key] of fields) {
        const want = expected[key] === "" ? undefined : expected[key];
        const got = actual[col] === "" ? undefined : actual[col];
        if (got !== want && String(got ?? "") !== String(want ?? "")) {
          fail(
            `${mode} ${sheet} 행 ${index + 2} ${key}: 파일=${String(got)} 배정=${String(want)}`
          );
        }
      }
    });
  }
}

function runMode(mode: AssignmentMode) {
  const out = join(RESULTS, `_test_${mode}.xlsx`);
  execFileSync(
    "npm",
    [
      "run",
      "local:assign",
      "--",
      inputPath(),
      `--mode=${mode}`,
      "--out",
      out,
    ],
    { cwd: ROOT, stdio: "inherit" }
  );

  const { applicants } = parseGoogleFormExcel(inputPath(), { mode });
  const { data } = runOfflineAssignment(applicants, { mode });
  assertFormulas(out);
  sameSchedule(mode, out, data.days);

  const calculated = summaryTable(recalculate(out));
  const problems: string[] = [];
  for (const row of data.summary) {
    const alliance = String(row.Alliance);
    const got = calculated.get(alliance);
    if (!got) {
      problems.push(`${alliance}: 재계산 결과에 행이 없습니다.`);
      continue;
    }
    for (const header of SUMMARY_HEADERS.slice(1)) {
      const before = legacyNumber(row, header);
      const after = got[header];
      const day1Combined = mode === "v2" && header === "day1 Speedup";
      if (!day1Combined && before !== after) {
        problems.push(`${alliance} ${header}: 기존 ${before} / 재계산 ${after}`);
      }
    }
    if (mode === "v2") {
      const daySum = got["day1 Speedup"] + got["day2 Speedup"] + got["day4 Speedup"];
      if (got["Total Speedup"] !== daySum) {
        problems.push(
          `${alliance} Total Speedup ${got["Total Speedup"]} ≠ day 합 ${daySum}`
        );
      }
    }
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    fail(`${mode} Summary 가 기대와 다릅니다.`);
  }

  console.log(`\n=== ${mode} Summary (LibreOffice) ===`);
  console.log(
    ["Alliance", "day1 Speedup before", "day1 Speedup after", "Total before", "Total after"].join(
      "\t"
    )
  );
  for (const row of data.summary) {
    const alliance = String(row.Alliance);
    const got = calculated.get(alliance)!;
    console.log(
      [
        alliance,
        legacyNumber(row, "day1 Speedup"),
        got["day1 Speedup"],
        legacyNumber(row, "Total Speedup"),
        got["Total Speedup"],
      ].join("\t")
    );
  }
  return { out, calculated, data };
}

function editAlliance(source: string, baseline: Map<string, Record<string, number>>) {
  const wb = XLSX.readFile(source, { cellFormula: true, cellStyles: true });
  const ws = wb.Sheets.day1;
  let edited: { row: number; from: string; to: string; speedup: number } | null = null;
  for (let r = 1; r <= 48; r++) {
    const alliance = ws[XLSX.utils.encode_cell({ r, c: 6 })]?.v;
    const speedup = ws[XLSX.utils.encode_cell({ r, c: 7 })]?.v;
    if (typeof alliance !== "string" || alliance === "") continue;
    if (typeof speedup !== "number") continue;
    const other = [...baseline.keys()].find(
      (name) => name !== "Total" && name !== alliance
    );
    if (!other) fail("Alliance 를 옮길 다른 연맹이 없습니다.");
    ws[XLSX.utils.encode_cell({ r, c: 6 })] = {
      ...(ws[XLSX.utils.encode_cell({ r, c: 6 })] ?? {}),
      t: "s",
      v: other,
    };
    edited = { row: r + 1, from: alliance, to: other, speedup };
    break;
  }
  if (!edited) fail("day1 에서 Alliance 를 바꿀 배정 행을 찾지 못했습니다.");

  const dest = join(RESULTS, "_test_v1_alliance_edit.xlsx");
  XLSX.writeFile(wb, dest);
  const check = XLSX.readFile(dest, { cellFormula: true });
  const formula = check.Sheets.Summary?.[XLSX.utils.encode_cell({ r: 1, c: 2 })]?.f;
  if (!formula) fail("Alliance 수정 파일에 Summary 수식이 보존되지 않았습니다.");

  const after = summaryTable(recalculate(dest));
  const fromBefore = baseline.get(edited.from);
  const toBefore = baseline.get(edited.to);
  const fromAfter = after.get(edited.from);
  const toAfter = after.get(edited.to);
  if (!fromBefore || !toBefore || !fromAfter || !toAfter) {
    fail("Alliance 수정 전후 Summary 행을 찾지 못했습니다.");
  }
  const playerMoved =
    fromAfter["day1 Players"] === fromBefore["day1 Players"] - 1 &&
    toAfter["day1 Players"] === toBefore["day1 Players"] + 1;
  const speedupMoved =
    fromAfter["day1 Speedup"] === fromBefore["day1 Speedup"] - edited.speedup &&
    toAfter["day1 Speedup"] === toBefore["day1 Speedup"] + edited.speedup;
  if (!playerMoved || !speedupMoved) {
    fail(
      `Alliance 수정 후 Summary 가 따라가지 않습니다. ${edited.from}→${edited.to} ` +
        `행 ${edited.row}, speedup ${edited.speedup}. ` +
        `${edited.from} players ${fromBefore["day1 Players"]}→${fromAfter["day1 Players"]}, ` +
        `speedup ${fromBefore["day1 Speedup"]}→${fromAfter["day1 Speedup"]}; ` +
        `${edited.to} players ${toBefore["day1 Players"]}→${toAfter["day1 Players"]}, ` +
        `speedup ${toBefore["day1 Speedup"]}→${toAfter["day1 Speedup"]}`
    );
  }
  console.log(
    `\nAlliance edit: day1 row ${edited.row} ${edited.from} → ${edited.to} ` +
      `(speedup ${edited.speedup}). Summary players/speedup moved with it.`
  );
}

function selfCheckFirstTerm() {
  const cases: [string | number | null, number][] = [
    [72, 72],
    ["1+300=301", 1],
    ["0+60=60", 0],
    ["", 0],
    [null, 0],
  ];
  for (const [value, expected] of cases) {
    const got = firstSpeedupTerm(value);
    if (got !== expected) fail(`firstSpeedupTerm(${String(value)}) = ${got}, expected ${expected}`);
  }
}

function main() {
  selfCheckFirstTerm();
  const v1 = runMode("v1");
  runMode("v2");
  editAlliance(v1.out, v1.calculated);
  console.log("\nSummary formula checks passed.");
}

main();
