import type { ImportedPerGameStats, ImportedPlayerRecord, ImportedTeamRecord } from "./providers/types";
import { validateRealPayload, type RealPayload } from "./real";

type FieldChange = { id: string; name: string; fields: string[] };

export interface RealPayloadDiff {
  current: { provider: string | null; season: number | null; players: number; teams: number; draftPicks: number };
  candidate: { provider: string | null; season: number | null; players: number; teams: number; draftPicks: number };
  teams: {
    added: string[];
    removed: string[];
    changed: FieldChange[];
  };
  players: {
    added: string[];
    removed: string[];
    changed: FieldChange[];
    perGameChanged: string[];
    contractChanged: string[];
  };
  draftPicks: { added: string[]; removed: string[]; changed: string[] };
}

export interface RealPayloadGateCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RealPayloadGate {
  valid: boolean;
  issues: string[];
  checks: RealPayloadGateCheck[];
}

function recordId(record: { externalId?: string; abbr?: string }): string {
  return String(record.externalId || record.abbr || "").trim();
}

function metaSummary(payload: RealPayload) {
  const records = [
    ...(Array.isArray(payload?.teams) ? payload.teams : []),
    ...(Array.isArray(payload?.players) ? payload.players : []),
  ];
  const first = records.find((record) => record.meta);
  return {
    provider: first?.meta?.provider ?? null,
    season: first?.meta?.season ?? null,
  };
}

function indexById<T extends { externalId?: string; abbr?: string }>(records: T[]): Map<string, T> {
  return new Map(records.map((record) => [recordId(record), record]));
}

function differingFields(before: Record<string, unknown>, after: Record<string, unknown>, fields: string[]): string[] {
  return fields.filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null));
}

function teamFields(before: ImportedTeamRecord, after: ImportedTeamRecord): string[] {
  return differingFields(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
    "abbr", "city", "name", "conference", "division", "color",
  ]);
}

function perGameSignature(stats: ImportedPerGameStats | undefined): string {
  return JSON.stringify(stats ?? null);
}

function contractSignature(player: ImportedPlayerRecord): string {
  return JSON.stringify(player.contract ?? null);
}

function pickSignature(pick: NonNullable<RealPayload["draftPicks"]>[number]): string {
  return JSON.stringify({
    year: pick.year,
    round: pick.round,
    originalTeamAbbr: pick.originalTeamAbbr,
    holderTeamAbbr: pick.holderTeamAbbr,
    protection: pick.protection,
  });
}

function playerFields(before: ImportedPlayerRecord, after: ImportedPlayerRecord): string[] {
  const fields = differingFields(
    before as unknown as Record<string, unknown>,
    after as unknown as Record<string, unknown>,
    [
      "name", "position", "secondPosition", "teamAbbr", "age", "heightCm", "weightKg",
      "draftYear", "yearsPro", "potential", "potentialLow", "potentialHigh", "statLine",
    ],
  );
  if (perGameSignature(before.perGame) !== perGameSignature(after.perGame)) fields.push("perGame");
  if (contractSignature(before) !== contractSignature(after)) fields.push("contract");
  return fields;
}

export function duplicateIds(payload: RealPayload): { teams: string[]; players: string[] } {
  function duplicates(records: Array<{ externalId?: string; abbr?: string }>): string[] {
    const seen = new Set<string>();
    const duplicate = new Set<string>();
    for (const record of records) {
      const id = recordId(record);
      if (!id) continue;
      if (seen.has(id)) duplicate.add(id);
      seen.add(id);
    }
    return [...duplicate].sort();
  }
  return {
    teams: duplicates(Array.isArray(payload?.teams) ? payload.teams : []),
    players: duplicates(Array.isArray(payload?.players) ? payload.players : []),
  };
}

function invalidPerGameIds(payload: RealPayload): string[] {
  const players = Array.isArray(payload?.players) ? payload.players : [];
  return players.filter((player) => {
    const stats = player.perGame;
    if (!stats) return false;
    const bounded = (value: number | null | undefined, min: number, max: number) =>
      value == null || (Number.isFinite(value) && value >= min && value <= max);
    return !bounded(stats.g, 0, 100) || !bounded(stats.gs, 0, 100) ||
      !bounded(stats.mpg, 0, 60) || !bounded(stats.ppg, 0, 60) ||
      !bounded(stats.rpg, 0, 35) || !bounded(stats.apg, 0, 35) ||
      !bounded(stats.spg, 0, 10) || !bounded(stats.bpg, 0, 10) ||
      !bounded(stats.fgPct, 0, 1) || !bounded(stats.tpPct, 0, 1) || !bounded(stats.ftPct, 0, 1);
  }).map((player) => recordId(player)).filter(Boolean).sort();
}

export function diffRealPayload(current: RealPayload, candidate: RealPayload): RealPayloadDiff {
  const currentTeamList = Array.isArray(current?.teams) ? current.teams : [];
  const candidateTeamList = Array.isArray(candidate?.teams) ? candidate.teams : [];
  const currentPlayerList = Array.isArray(current?.players) ? current.players : [];
  const candidatePlayerList = Array.isArray(candidate?.players) ? candidate.players : [];
  const currentPickList = Array.isArray(current?.draftPicks) ? current.draftPicks : [];
  const candidatePickList = Array.isArray(candidate?.draftPicks) ? candidate.draftPicks : [];
  const currentTeams = indexById(currentTeamList);
  const candidateTeams = indexById(candidateTeamList);
  const currentPlayers = indexById(currentPlayerList);
  const candidatePlayers = indexById(candidatePlayerList);

  const currentTeamIds = [...currentTeams.keys()];
  const candidateTeamIds = [...candidateTeams.keys()];
  const currentPlayerIds = [...currentPlayers.keys()];
  const candidatePlayerIds = [...candidatePlayers.keys()];

  const teamAdded = candidateTeamIds.filter((id) => !currentTeams.has(id)).sort();
  const teamRemoved = currentTeamIds.filter((id) => !candidateTeams.has(id)).sort();
  const teamChanged = candidateTeamIds.flatMap((id) => {
    const before = currentTeams.get(id);
    const after = candidateTeams.get(id);
    if (!before || !after) return [];
    const fields = teamFields(before, after);
    return fields.length ? [{ id, name: after.name, fields }] : [];
  });

  const playerAdded = candidatePlayerIds.filter((id) => !currentPlayers.has(id)).sort();
  const playerRemoved = currentPlayerIds.filter((id) => !candidatePlayers.has(id)).sort();
  const playerChanged: FieldChange[] = [];
  const perGameChanged: string[] = [];
  const contractChanged: string[] = [];
  for (const id of candidatePlayerIds) {
    const before = currentPlayers.get(id);
    const after = candidatePlayers.get(id);
    if (!before || !after) continue;
    const fields = playerFields(before, after);
    if (fields.length) playerChanged.push({ id, name: after.name, fields });
    if (perGameSignature(before.perGame) !== perGameSignature(after.perGame)) perGameChanged.push(id);
    if (contractSignature(before) !== contractSignature(after)) contractChanged.push(id);
  }

  const currentPicks = new Map(currentPickList.map((pick) => [pick.externalId, pick]));
  const candidatePicks = new Map(candidatePickList.map((pick) => [pick.externalId, pick]));
  const pickIds = [...new Set([...currentPicks.keys(), ...candidatePicks.keys()])];
  const pickAdded = pickIds.filter((id) => !currentPicks.has(id)).sort();
  const pickRemoved = pickIds.filter((id) => !candidatePicks.has(id)).sort();
  const pickChanged = pickIds
    .filter((id) => currentPicks.has(id) && candidatePicks.has(id))
    .filter((id) => pickSignature(currentPicks.get(id)!) !== pickSignature(candidatePicks.get(id)!))
    .sort();

  const currentMeta = metaSummary(current);
  const candidateMeta = metaSummary(candidate);
  return {
    current: { ...currentMeta, players: currentPlayerList.length, teams: currentTeamList.length, draftPicks: currentPickList.length },
    candidate: { ...candidateMeta, players: candidatePlayerList.length, teams: candidateTeamList.length, draftPicks: candidatePickList.length },
    teams: { added: teamAdded, removed: teamRemoved, changed: teamChanged },
    players: {
      added: playerAdded,
      removed: playerRemoved,
      changed: playerChanged,
      perGameChanged: perGameChanged.sort(),
      contractChanged: contractChanged.sort(),
    },
    draftPicks: { added: pickAdded, removed: pickRemoved, changed: pickChanged },
  };
}

/**
 * Release gate for replacing the committed playable snapshot. The checks are
 * intentionally conservative: an update may add or remove individual
 * players, but it cannot remove a team, shrink to a demo-sized roster, or
 * introduce duplicate identifiers.
 */
export function evaluateRealPayloadGate(candidate: RealPayload, diff?: RealPayloadDiff): RealPayloadGate {
  const issues = validateRealPayload(candidate);
  const teams = Array.isArray(candidate?.teams) ? candidate.teams : [];
  const players = Array.isArray(candidate?.players) ? candidate.players : [];
  const duplicates = duplicateIds(candidate);
  const invalidStats = invalidPerGameIds(candidate);
  const draftPicks = Array.isArray(candidate?.draftPicks) ? candidate.draftPicks : [];
  if (duplicates.teams.length) issues.push(`球队 externalId 重复：${duplicates.teams.join(", ")}`);
  if (duplicates.players.length) issues.push(`球员 externalId 重复：${duplicates.players.slice(0, 10).join(", ")}`);
  if (invalidStats.length) issues.push(`真实场均范围异常：${invalidStats.slice(0, 10).join(", ")}`);

  const actualDiff = diff;
  const checks: RealPayloadGateCheck[] = [
    { name: "provenance", ok: issues.length === 0, detail: issues.length ? issues.join("；") : "来源元数据完整" },
    { name: "team-count", ok: teams.length === 30, detail: `球队 ${teams.length}/30` },
    { name: "roster-size", ok: players.length >= 300, detail: `球员 ${players.length}（至少 300）` },
    {
      name: "per-game-coverage",
      ok: players.filter((player) => player.perGame?.ppg != null && player.perGame?.mpg != null).length >= 250,
      detail: `含真实场均 ${players.filter((player) => player.perGame?.ppg != null && player.perGame?.mpg != null).length}（至少 250）`,
    },
    { name: "unique-team-ids", ok: duplicates.teams.length === 0, detail: duplicates.teams.length ? duplicates.teams.join(", ") : "无重复" },
    { name: "unique-player-ids", ok: duplicates.players.length === 0, detail: duplicates.players.length ? duplicates.players.slice(0, 10).join(", ") : "无重复" },
    { name: "per-game-sanity", ok: invalidStats.length === 0, detail: invalidStats.length ? invalidStats.slice(0, 10).join(", ") : "场均范围正常" },
    { name: "draft-pick-ledger", ok: draftPicks.length === 420, detail: `选秀权 ${draftPicks.length}/420` },
    {
      name: "no-team-removal",
      ok: !actualDiff || actualDiff.teams.removed.length === 0,
      detail: actualDiff ? (actualDiff.teams.removed.length ? `移除 ${actualDiff.teams.removed.join(", ")}` : "没有移除球队") : "需要与当前快照比较",
    },
  ];
  return { valid: issues.length === 0 && checks.every((check) => check.ok), issues, checks };
}

