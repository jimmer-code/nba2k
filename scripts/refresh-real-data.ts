// Refresh current NBA rosters and the future pick ledger, then atomically
// promote one playable snapshot. Existing contract/stat facts are retained by
// stable player id or normalized name; the roster source is allowed to add,
// remove, or move players.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { desc, eq } from "drizzle-orm";
import { getDb } from "../src/db";
import { events as eventsT, saves as savesT } from "../src/db/schema";
import { importData } from "../src/server/import";
import { promoteRealPayload } from "../src/data/real-promotion";
import type { RealPayload } from "../src/data/real";
import type { ImportedDraftPickRecord } from "../src/data/providers/types";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PICKS_SOURCE = "https://hoopsnightly.com/draft-picks";
const UA = "NBA2K-Importer/1.0 (daily factual roster and draft-pick refresh)";
const TEAM_SLUG_TO_ABBR: Record<string, string> = {
  "76ers": "PHI", hawks: "ATL", celtics: "BOS", nets: "BKN", hornets: "CHA", bulls: "CHI",
  cavaliers: "CLE", mavericks: "DAL", nuggets: "DEN", pistons: "DET", warriors: "GSW", rockets: "HOU",
  pacers: "IND", clippers: "LAC", lakers: "LAL", grizzlies: "MEM", heat: "MIA", timberwolves: "MIN",
  pelicans: "NOP", knicks: "NYK", thunder: "OKC", magic: "ORL", "trail-blazers": "POR", kings: "SAC", suns: "PHX",
  spurs: "SAS", raptors: "TOR", jazz: "UTA", wizards: "WAS", bucks: "MIL",
};
const ABBR_ALIASES: Record<string, string> = { BRK: "BKN", GOS: "GSW", PHL: "PHI", SAN: "SAS", UTH: "UTA" };

function arg(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function decodeHtml(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&middot;/g, "·")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;|&#47;/g, "/")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

function normalizedName(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function curl(url: string): string {
  return execFileSync("curl", ["-sS", "-L", "--fail", "-A", UA, "--max-time", "90", url], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function fetchRoster(tempPath: string) {
  const loader = path.join(ROOT, "node_modules", "tsx", "dist", "loader.mjs");
  const result = spawnSync(process.execPath, ["--import", loader, path.join(ROOT, "scripts", "fetch-nba-rosters.ts"), "--output", tempPath], {
    cwd: ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`名单抓取失败，退出码 ${result.status}`);
  return JSON.parse(fs.readFileSync(tempPath, "utf8")) as Pick<RealPayload, "teams" | "players">;
}

function pickTerms(title: string, round: 1 | 2): string {
  const marker = round === 1 ? "1st:" : "2nd:";
  const start = title.indexOf(marker);
  if (start < 0) return title;
  const tail = title.slice(start + marker.length);
  const end = round === 1 ? tail.indexOf("2nd:") : -1;
  return decodeHtml(end >= 0 ? tail.slice(0, end) : tail);
}

function holderFor(original: string, terms: string): string {
  const normalize = (abbr: string) => ABBR_ALIASES[abbr.toUpperCase()] ?? abbr.toUpperCase();
  const direct = terms.match(/^To\s+([A-Z]{3})\b/);
  if (direct) return normalize(direct[1]);
  if (/^Forfeited\b/i.test(terms)) {
    const forfeitedTo = terms.match(/(?:^|[;·])\s*([A-Z]{3})\b/);
    if (forfeitedTo) return normalize(forfeitedTo[1]);
  }
  if (/\bOwn\b/i.test(terms)) return original;
  const destination = terms.match(/\bto\s+([A-Z]{3})\b/i);
  return destination ? normalize(destination[1]) : original;
}

function protectionFor(terms: string) {
  const protectedRange = terms.match(/\b1\s*[-–]\s*(\d+)\s+protected\b/i);
  const x = protectedRange ? Number(protectedRange[1]) : null;
  return {
    type: x ? "LOTTERY_TOP_X" as const : "NONE" as const,
    x,
    yearShift: x ? 1 : 0,
    description: terms,
  };
}

function fetchDraftPicks(retrievedAt: string, html = curl(PICKS_SOURCE)): { draftPicks: ImportedDraftPickRecord[]; draftPickMeta: RealPayload["draftPickMeta"] } {
  const table = html.match(/<table class="dp-m">([\s\S]*?)<\/table>/)?.[1];
  if (!table) throw new Error("选秀权页面缺少 team ledger 表格");
  const picks: ImportedDraftPickRecord[] = [];
  const rows = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((match) => match[1]);
  for (const row of rows) {
    const slug = row.match(/href="\/teams\/([^/]+)\/draft-picks"/)?.[1];
    const original = slug ? TEAM_SLUG_TO_ABBR[slug] : undefined;
    if (!original) continue;
    const cells = [...row.matchAll(/<td\b[^>]*>[\s\S]*?<\/td>/g)].map((match) => match[0]);
    const titles = cells.slice(1, 8).map((cell) => cell.match(/title="([\s\S]*?)"/)?.[1] ?? "");
    if (titles.length !== 7) throw new Error(`选秀权页面的 ${original} 年份列不完整`);
    titles.forEach((title, index) => {
      const year = 2027 + index;
      for (const round of [1, 2] as const) {
        const terms = pickTerms(title, round);
        picks.push({
          externalId: `pk-${year}-${round}-${original}`,
          year,
          round,
          originalTeamAbbr: original,
          holderTeamAbbr: holderFor(original, terms),
          protection: protectionFor(terms),
        });
      }
    });
  }
  if (picks.length !== 420) throw new Error(`选秀权数量异常：${picks.length}/420`);
  return {
    draftPicks: picks,
    draftPickMeta: {
      provider: "HOOPS_NIGHTLY",
      sourceUrl: PICKS_SOURCE,
      retrievedAt,
      season: 2027,
      licenseNote: "来源：Hoops Nightly 公开选秀权 ledger；条件、保护和互换原文保存在每个选秀权的 terms 中。",
    },
  };
}

function mergeRoster(current: RealPayload, fresh: Pick<RealPayload, "teams" | "players">): RealPayload {
  const byId = new Map(current.players.map((player) => [player.externalId, player]));
  const byName = new Map(current.players.map((player) => [normalizedName(player.name), player]));
  const players = fresh.players.map((player) => {
    const previous = byId.get(player.externalId) ?? byName.get(normalizedName(player.name));
    return previous
      ? { ...player, perGame: previous.perGame, contract: previous.contract, statLine: previous.statLine, draftYear: previous.draftYear, yearsPro: previous.yearsPro }
      : player;
  });
  return { ...current, teams: fresh.teams, players };
}

function pristineSaveIds(season: number): string[] {
  const db = getDb();
  const start = Date.parse(`${season - 1}-10-21T00:00:00Z`);
  return db.select().from(savesT).orderBy(desc(savesT.createdAt)).all().filter((save) => {
    if (save.season !== season || save.phase !== "REGULAR_SEASON") return false;
    const age = Date.parse(save.currentDate) - start;
    if (age < 0 || age > 3 * 86_400_000) return false;
    const events = db.select({ category: eventsT.category, actor: eventsT.actor }).from(eventsT).where(eq(eventsT.saveId, save.id)).all();
    return events.every((event) => event.category === "SYSTEM" && event.actor === "USER");
  }).map((save) => save.id);
}

function clearAssistantHistory(saveId: string) {
  const dataDir = process.env.NBA2K_DATA;
  if (!dataDir) return;
  const controlPath = path.join(path.resolve(dataDir), "control.db");
  if (!fs.existsSync(controlPath)) return;
  const db = new Database(controlPath);
  try {
    db.prepare("DELETE FROM history WHERE save = ?").run(saveId);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("no such table")) throw error;
  } finally {
    db.close();
  }
}

async function main() {
  const targetArg = arg("--target");
  const payloadDir = process.env.NBA2K_REAL_PAYLOAD_DIR ?? path.join(ROOT, "src", "data", "real");
  const payloadFile = process.env.NBA2K_REAL_PAYLOAD_FILE ?? "nba-real-2026-27.json";
  const target = path.resolve(targetArg ?? path.join(payloadDir, payloadFile));
  const currentPath = fs.existsSync(target) ? target : path.join(ROOT, "src", "data", "real", "nba-real-2026-27.json");
  const current = JSON.parse(fs.readFileSync(currentPath, "utf8")) as RealPayload;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nba2k-refresh-"));
  const retrievedAt = new Date().toISOString();
  try {
    const rosterFile = arg("--roster-file");
    const fresh = rosterFile
      ? JSON.parse(fs.readFileSync(path.resolve(rosterFile), "utf8")) as Pick<RealPayload, "teams" | "players">
      : fetchRoster(path.join(tempDir, "roster.json"));
    const picksHtmlFile = arg("--picks-html");
    const picks = fetchDraftPicks(retrievedAt, picksHtmlFile ? fs.readFileSync(path.resolve(picksHtmlFile), "utf8") : undefined);
    const candidate = { ...mergeRoster(current, fresh), ...picks };
    const candidatePath = path.join(tempDir, "candidate.json");
    fs.writeFileSync(candidatePath, JSON.stringify(candidate));
    const report = promoteRealPayload(target, candidatePath, {
      promote: true,
      backupDir: path.join(path.dirname(target), "backups"),
    });
    console.log(JSON.stringify({
      target,
      gate: report.gate,
      diff: report.diff && {
        players: report.diff.players,
        draftPicks: report.diff.draftPicks,
      },
      promoted: report.promoted,
      backupPath: report.backupPath,
    }, null, 2));
    if (!report.promoted) throw new Error("候选真实数据未通过闸门，未替换当前快照");

    if (process.argv.includes("--refresh-pristine")) {
      const payload = JSON.parse(fs.readFileSync(target, "utf8")) as RealPayload;
      const saveIds = pristineSaveIds(payload.players[0]?.meta.season ?? 2027);
      for (const saveId of saveIds) {
        await importData(saveId, payload);
        clearAssistantHistory(saveId);
      }
      console.log(JSON.stringify({ refreshedPristineSaves: saveIds }, null, 2));
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`真实数据刷新失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
