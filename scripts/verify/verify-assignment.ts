#!/usr/bin/env npx tsx
/**
 * Verify an assignment.
 *
 * Default: the local result workbook in results/ (no Supabase).
 *   npm run verify:assignment
 *   npm run verify:assignment -- "results/26.11.28 2614 SVS Reservation(결과).xlsx"
 *   A (응답) path is accepted too; the matching (결과) file is used.
 *
 * The result workbook is checked against a fresh run of the same form file
 * (mode read from the workbook: v2 if Summary says "v2: mon+tue").
 * Then V1–V5 run on that assignment.
 *
 * Database (previous behavior):
 *   npm run verify:assignment -- --db
 */
import { createClient } from "@supabase/supabase-js";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import * as XLSX from "xlsx";
import { runAssignmentChecks } from "../../src/lib/assignment-checks";
import { exportDayLabel } from "../../src/lib/export-grid";
import {
  assignmentSpeedup,
  runOfflineAssignment,
} from "../../src/lib/offline-assignment";
import { parseGoogleFormExcel } from "../../src/lib/parse-google-form-excel";
import { fetchAllPages } from "../../src/lib/supabase";
import {
  ASSIGNMENT_MODES,
  type AssignmentMode,
  type DayOfWeek,
} from "../../src/lib/types";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DAY_SHEETS: { sheet: string; day: DayOfWeek }[] = [
  { sheet: "day1", day: "mon" },
  { sheet: "day2", day: "tue" },
  { sheet: "day4", day: "thu" },
];

function nfc(name: string): string {
  return name.normalize("NFC");
}

function parseArgs() {
  const args = process.argv.slice(2);
  let db = false;
  let file: string | undefined;
  let mode: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--db") {
      db = true;
      continue;
    }
    if (a.startsWith("--mode=")) {
      mode = a.slice("--mode=".length);
      continue;
    }
    if (a === "--mode") {
      mode = args[++i];
      continue;
    }
    if (!a.startsWith("-") && !file) file = a;
  }
  return { db, file, mode };
}

function findNamed(dir: string, wantNfc: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const hit = names.find((n) => nfc(n) === wantNfc);
  return hit ? join(dir, hit) : undefined;
}

function latestResultFile(): string {
  const dir = resolve(root, "results");
  const files = readdirSync(dir)
    .filter((n) => nfc(n).includes("(결과)") && !n.startsWith("~$"))
    .map((n) => ({ path: join(dir, n), mtime: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (files.length === 0) {
    throw new Error("results/에 (결과) 엑셀이 없습니다. 결과 파일 경로를 넘겨 주세요.");
  }
  return files[0].path;
}

/** Bare file name, or a path that is not on disk, is looked up in results/. */
function locateGiven(fileArg: string): string {
  const direct = resolve(fileArg);
  if (existsSync(direct)) return direct;
  const resultsDir = resolve(root, "results");
  const found = findNamed(resultsDir, nfc(basename(fileArg)));
  return found ?? direct;
}

/** Pair a (응답) workbook with its (결과), or the reverse. */
function resolveWorkbooks(fileArg: string | undefined): { resultPath: string; responsePath: string } {
  const given = fileArg ? locateGiven(fileArg) : latestResultFile();
  const name = nfc(basename(given));
  const dir = dirname(given);
  const resultsDir = resolve(root, "results");

  let resultName: string;
  let responseName: string;
  if (name.includes("(응답)") && !name.includes("(결과)")) {
    responseName = name;
    resultName = name.replaceAll("(응답)", "(결과)");
  } else if (name.includes("(결과)")) {
    resultName = name;
    responseName = name.replaceAll("(결과)", "(응답)");
  } else {
    throw new Error(
      `파일명에 (응답) 또는 (결과)가 없습니다: ${basename(given)}`
    );
  }

  const resultPath = findNamed(dir, resultName) ?? findNamed(resultsDir, resultName);
  const responsePath = findNamed(dir, responseName) ?? findNamed(resultsDir, responseName);
  if (!resultPath) throw new Error(`결과 파일을 찾지 못했습니다: ${resultName}`);
  if (!responsePath) throw new Error(`응답 파일을 찾지 못했습니다: ${responseName}`);
  return { resultPath, responsePath };
}

function sheetRows(ws: XLSX.WorkSheet): unknown[][] {
  return XLSX.utils.sheet_to_json(ws, {
    header: 1,
    defval: "",
    raw: true,
  }) as unknown[][];
}

function detectMode(wb: XLSX.WorkBook): AssignmentMode {
  for (const name of wb.SheetNames) {
    const rows = sheetRows(wb.Sheets[name]);
    for (const row of rows) {
      for (const cell of row) {
        if (String(cell).includes("v2: mon+tue")) return "v2";
      }
    }
  }
  return "v1";
}

function playerIdCell(value: unknown): string {
  if (value === "" || value == null) return "";
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : String(value).trim();
}

function readSchedule(rows: unknown[][]): Map<string, string> {
  const placed = new Map<string, string>();
  for (let i = 1; i < rows.length; i++) {
    const day = String(rows[i]?.[0] ?? "");
    if (day !== "day1" && day !== "day2" && day !== "day4") break;
    const key = `${day}|${String(rows[i]?.[1] ?? "")}|${String(rows[i]?.[2] ?? "")}`;
    placed.set(key, playerIdCell(rows[i]?.[5]));
  }
  return placed;
}

function readWaitlistIds(rows: unknown[][]): string[] {
  const origin = 10;
  if (String(rows[0]?.[origin] ?? "") !== "Player Name") return [];
  const ids: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const id = playerIdCell(rows[i]?.[origin + 1]);
    if (!id) break;
    ids.push(id);
  }
  return ids;
}

function readFooterIds(rows: unknown[][]): string[] | null {
  let titleRow = -1;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i]?.[0] ?? "").includes("Tuesday only")) {
      titleRow = i;
      break;
    }
  }
  if (titleRow < 0) return null;
  const header = rows[titleRow + 1] ?? [];
  const idCol = header.findIndex((c) => String(c) === "player_id");
  if (idCol < 0) return [];
  const ids: string[] = [];
  for (let i = titleRow + 2; i < rows.length; i++) {
    const id = playerIdCell(rows[i]?.[idCol]);
    if (!id) break;
    ids.push(id);
  }
  return ids;
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  return as.every((id, i) => id === bs[i]);
}

function verifyLocal(fileArg: string | undefined, modeArg: string | undefined) {
  const { resultPath, responsePath } = resolveWorkbooks(fileArg);
  const wb = XLSX.read(readFileSync(resultPath), { cellDates: true });
  const detected = detectMode(wb);
  const mode = (modeArg ?? detected) as AssignmentMode;
  if (!(ASSIGNMENT_MODES as readonly string[]).includes(mode)) {
    throw new Error(`--mode must be one of: ${ASSIGNMENT_MODES.join(", ")} (got "${mode}").`);
  }

  console.log("로컬 엑셀 검증");
  console.log(`  결과: ${resultPath}`);
  console.log(`  응답: ${responsePath}`);
  console.log(`  mode: ${mode}${modeArg ? "" : " (엑셀에서 읽음)"}`);

  const { applicants } = parseGoogleFormExcel(responsePath, { mode });
  if (applicants.length === 0) {
    throw new Error("응답 파일에 유효한 신청이 없습니다.");
  }
  const { data, slots, assignments } = runOfflineAssignment(applicants, { mode });

  const mismatches: string[] = [];
  for (const { sheet, day } of DAY_SHEETS) {
    const ws = wb.Sheets[sheet];
    if (!ws) {
      mismatches.push(`${sheet} 시트가 없습니다.`);
      continue;
    }
    const rows = sheetRows(ws);
    const actual = readSchedule(rows);
    const expectedRows = data.days[exportDayLabel(day)].schedule;
    const expected = new Map<string, string>();
    for (const r of expectedRows) {
      const key = `${r.Day}|${r["Block (UTC)"]}|${r["Slot # (1-4)"]}`;
      expected.set(key, playerIdCell(r["Player ID"]));
    }
    const keys = new Set([...Array.from(actual.keys()), ...Array.from(expected.keys())]);
    for (const key of Array.from(keys)) {
      const got = actual.get(key);
      const want = expected.get(key);
      if (got === want) continue;
      mismatches.push(
        `${sheet} ${key}: 엑셀 ${got ?? "(없음)"} / 재계산 ${want ?? "(없음)"}`
      );
    }

    const actualWait = readWaitlistIds(rows);
    const expectedWait = data.days[exportDayLabel(day)].waitlist.map((r) =>
      playerIdCell(r["Player ID"])
    );
    if (!sameIds(actualWait, expectedWait)) {
      mismatches.push(
        `${sheet} 대기열 인원이 다릅니다. 엑셀 ${actualWait.length}명 / 재계산 ${expectedWait.length}명`
      );
    }

    if (day === "mon") {
      const actualFooter = readFooterIds(rows);
      const expectedFooter = (data.days[exportDayLabel(day)].footer?.rows ?? []).map((r) =>
        playerIdCell(r.player_id)
      );
      if (actualFooter == null && expectedFooter.length === 0) continue;
      if (actualFooter == null) {
        mismatches.push("day1에 Tuesday only 표가 없습니다.");
      } else if (!sameIds(actualFooter, expectedFooter)) {
        mismatches.push(
          `Tuesday only 인원이 다릅니다. 엑셀 ${actualFooter.length}명 / 재계산 ${expectedFooter.length}명`
        );
      }
    }
  }

  if (mismatches.length) {
    console.error(`\n엑셀과 재계산 결과가 ${mismatches.length}건 다릅니다:`);
    for (const line of mismatches.slice(0, 30)) console.error(`  - ${line}`);
    if (mismatches.length > 30) console.error(`  - … ${mismatches.length - 30}건 더`);
    process.exit(1);
  }
  console.log("엑셀 배정 = 응답 파일 재계산");

  const applicantById = new Map(applicants.map((a) => [a.playerId, a]));
  const { errors } = runAssignmentChecks({
    slots,
    assigned: assignments,
    preferences: applicants.flatMap((a) =>
      a.days.flatMap((d) =>
        d.preferredBlocks.map((block) => ({
          player_id: a.playerId,
          day_of_week: d.dayOfWeek,
          block_start_utc: block,
        }))
      )
    ),
    speedupFor: (playerId, day) => {
      const a = applicantById.get(playerId);
      return a ? assignmentSpeedup(a, day as DayOfWeek, mode) : 0;
    },
  });
  if (errors > 0) process.exit(1);
}

function loadEnv(): Record<string, string> {
  return Object.fromEntries(
    readFileSync(resolve(root, ".env.local"), "utf8")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
      })
  );
}

async function verifyDatabase() {
  console.log("Starting verification (database)...");
  const env = loadEnv();
  const supabase = createClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY
  );

  const { data: cycleData } = await supabase
    .from("settings")
    .select("value")
    .eq("key", "current_cycle_id")
    .single();
  const cycleId = parseInt(cycleData?.value ?? "1", 10);

  const { data: slotsData } = await supabase.from("slots").select("*");
  const slots = slotsData ?? [];

  const { data: resData, error: resError } = await fetchAllPages(async (from, to) =>
    await supabase
      .from("reservations")
      .select("*")
      .eq("cycle_id", cycleId)
      .order("player_id")
      .order("status")
      .range(from, to)
  );
  if (resError) {
    throw new Error(`Failed to load reservations: ${resError.message}`);
  }
  const reservations = resData ?? [];

  const { data: prefData, error: prefError } = await fetchAllPages(async (from, to) =>
    await supabase
      .from("preferences")
      .select("*")
      .eq("cycle_id", cycleId)
      .order("player_id")
      .order("day_of_week")
      .order("block_start_utc")
      .range(from, to)
  );
  if (prefError) {
    throw new Error(`Failed to load preferences: ${prefError.message}`);
  }
  const preferences = prefData ?? [];

  const { data: playersData } = await supabase.from("players").select("*");
  const players = playersData ?? [];

  const assigned = reservations.filter((r) => r.status === "assigned" && r.slot_id !== null);
  const eliminatedPlayerIds = new Set<number>(
    reservations
      .filter((r) => r.status === "eliminated" && r.slot_id === null)
      .map((r) => r.player_id)
  );

  const playerMap = new Map<number, { name?: string; speedup_mon?: number; speedup_tue?: number; speedup_thu?: number }>();
  for (const p of players) playerMap.set(p.player_id, p);

  function getSpeedup(playerId: number, day: string): number {
    const p = playerMap.get(playerId);
    if (!p) return 0;
    if (day === "mon") return p.speedup_mon ?? 0;
    if (day === "tue") return p.speedup_tue ?? 0;
    if (day === "thu") return p.speedup_thu ?? 0;
    return 0;
  }

  const { errors } = runAssignmentChecks({
    slots,
    assigned,
    preferences,
    speedupFor: getSpeedup,
    eliminatedPlayerIds,
    playerName: (playerId) => playerMap.get(playerId)?.name ?? "?",
  });

  if (errors > 0) process.exit(1);
}

const { db, file, mode } = parseArgs();
if (db) {
  verifyDatabase().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  try {
    verifyLocal(file, mode);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
