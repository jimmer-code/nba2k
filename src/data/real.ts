// Loader for the committed real-NBA payload asset (src/data/real/*.json).
// Kept dependency-free so both the server engine and the seeding bootstrap
// can use it without import cycles.

import fs from "node:fs";
import path from "node:path";
import type { ImportPayload } from "./providers/types";

const REAL_PAYLOAD_DIR = process.env.NBA2K_REAL_PAYLOAD_DIR ?? path.join(process.cwd(), "src", "data", "real");
const REAL_PAYLOAD_FILE = process.env.NBA2K_REAL_PAYLOAD_FILE ?? "nba-real-2026-27.json";

export const REAL_PAYLOAD_PATH = path.join(REAL_PAYLOAD_DIR, REAL_PAYLOAD_FILE);

export interface RealPayload extends ImportPayload {
  contractMeta?: { provider: string; sourceUrl: string; retrievedAt: string; season: number; licenseNote: string };
}

export function realPayloadExists(): boolean {
  return fs.existsSync(REAL_PAYLOAD_PATH);
}

export function loadRealPayload(): RealPayload | null {
  if (!realPayloadExists()) return null;
  const payload = JSON.parse(fs.readFileSync(REAL_PAYLOAD_PATH, "utf8")) as RealPayload;
  const issues = validateRealPayload(payload);
  if (issues.length) {
    throw new Error(`真实 NBA 数据快照校验失败：${issues.join("；")}`);
  }
  return payload;
}

/** Validate provenance before a payload can become a playable league. */
export function validateRealPayload(payload: RealPayload): string[] {
  const issues: string[] = [];
  const teams = Array.isArray(payload?.teams) ? payload.teams : [];
  const players = Array.isArray(payload?.players) ? payload.players : [];
  if (teams.length !== 30) issues.push(`球队数量应为 30，实际为 ${teams.length}`);
  if (!players.length) issues.push("球员记录为空");
  for (const [index, record] of [...teams, ...players].entries()) {
    const meta = record.meta;
    if (!meta?.provider || !meta.sourceUrl || !meta.retrievedAt || !meta.season || !meta.licenseNote) {
      issues.push(`第 ${index + 1} 条记录缺少完整来源元数据`);
      if (issues.length >= 10) break;
    } else if (Number.isNaN(Date.parse(meta.retrievedAt))) {
      issues.push(`第 ${index + 1} 条记录的 retrievedAt 无效`);
      if (issues.length >= 10) break;
    }
  }
  if (payload?.contractMeta) {
    const meta = payload.contractMeta;
    if (!meta.provider || !meta.sourceUrl || !meta.retrievedAt || !meta.season || !meta.licenseNote) {
      issues.push("合同数据缺少完整来源元数据");
    }
  }
  if (payload?.draftPicks) {
    if (!Array.isArray(payload.draftPicks)) issues.push("draftPicks 必须是数组");
    for (const [index, pick] of payload.draftPicks.entries()) {
      if (!pick.externalId || !Number.isInteger(pick.year) || ![1, 2].includes(pick.round) || !pick.originalTeamAbbr || !pick.holderTeamAbbr) {
        issues.push(`第 ${index + 1} 条选秀权记录无效`);
        if (issues.length >= 10) break;
      }
    }
    if (payload.draftPickMeta) {
      const meta = payload.draftPickMeta;
      if (!meta.provider || !meta.sourceUrl || !meta.retrievedAt || !meta.season || !meta.licenseNote) {
        issues.push("选秀权数据缺少完整来源元数据");
      }
    }
  }
  return issues;
}
