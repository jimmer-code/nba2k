import { and, count, desc, eq, like, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { awards, events, players, saves, teams, type SaveRow } from "@/db/schema";
import { adjust, goals, newCareer, type GmCareer } from "@/domain/gm";
import { seasonHonors } from "@/domain/gmSeason";
import type { RotationConfig } from "@/domain/sim/game";
import type { LeagueState } from "@/domain/sim/season";

interface HistoryEntry {
  season: number;
  champion: string;
  championTeam: string | null;
  mvp: string;
  dpoy: string;
  roy: string;
  fmvp: string;
  allNba: string[];
  milestones: string[];
  steals: string[];
}

function history(saveId: string) {
  const rows = getDb().select({
    season: awards.season, type: awards.type, detail: awards.detail, player: players.name, team: teams.name, abbr: teams.abbr,
  }).from(awards)
    .leftJoin(players, eq(players.id, awards.playerId))
    .leftJoin(teams, eq(teams.id, awards.teamId))
    .where(eq(awards.saveId, saveId))
    .orderBy(desc(awards.season), sql`awards.rowid`).all();
  const seasons = new Map<number, HistoryEntry>();
  for (const row of rows) {
    const entry: HistoryEntry = seasons.get(row.season) ?? {
      season: row.season, champion: "未记录", championTeam: null, mvp: "未记录", dpoy: "未记录", roy: "未评出", fmvp: "未记录",
      allNba: [], milestones: [], steals: [],
    };
    switch (row.type) {
      case "CHAMPION":
        entry.champion = row.detail ?? row.team ?? "未记录";
        entry.championTeam = row.abbr;
        entry.milestones.push(`冠军旗帜 · ${row.season} 年 ${entry.champion}`);
        break;
      case "MVP": if (row.player) entry.mvp = row.player; break;
      case "DPOY": if (row.player) entry.dpoy = row.player; break;
      case "ROY": if (row.player) entry.roy = row.player; break;
      case "FMVP": if (row.player) entry.fmvp = row.player; break;
      case "ALL_NBA": if (row.player) entry.allNba.push(row.player); break;
      case "STEAL": if (row.detail) entry.steals.push(row.detail); break;
      case "MILESTONE": if (row.detail) entry.milestones.push(row.detail); break;
    }
    seasons.set(row.season, entry);
  }
  return [...seasons.values()];
}

export function recordAwards(state: LeagueState, champion: string | null, user: string | null, review?: string) {
  const honors = seasonHonors(state, champion, user, review);
  const { saveId, season } = state;
  getDb().transaction((tx) => {
    for (const honor of honors) {
      tx.insert(awards).values({
        id: globalThis.crypto.randomUUID(), saveId, season, type: honor.type,
        playerId: honor.player ? `${saveId}:${honor.player.id}` : null,
        teamId: honor.teamId ? `${saveId}:${honor.teamId}` : null,
        detail: honor.detail ?? null,
      }).run();
    }
    if (champion) {
      const teamId = `${saveId}:${champion}`;
      const titles = tx.select({ n: count() }).from(awards).where(and(eq(awards.teamId, teamId), eq(awards.type, "CHAMPION"))).get()!;
      tx.update(teams).set({ championships: titles.n }).where(eq(teams.id, teamId)).run();
    }
  });
  return honors.filter((h) => h.type !== "MILESTONE" && h.type !== "STEAL")
    .map((h) => ({ type: h.type, player: h.player?.name ?? null, team: h.type === "CHAMPION" ? h.detail ?? null : null }));
}

export function careerFor(save: SaveRow) {
  const db = getDb();
  const teamId = String(save.phaseState?.userTeamId ?? "");
  const team = db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.saveId, save.id))).get();
  if (!team) throw new Error("存档中找不到执教球队");
  const career = (save.phaseState?.gm as GmCareer | undefined) ?? newCareer(team.aiPhase);
  const pending = career.pending;
  if (pending) {
    const subject = pending.playerId ? db.select().from(players).where(and(
      eq(players.id, `${save.id}:${pending.playerId}`), eq(players.teamId, teamId),
    )).get() : undefined;
    // Trades, waivers, independent extensions and injury healing can all retire a prompt.
    if (pending.date !== save.currentDate || (pending.playerId && !subject)
        || (pending.kind === "injury" && !subject?.injury)
        || (pending.kind === "extension" && subject && subject.contract.years.length > 2)) {
      career.pending = null;
    }
  }
  return { career, teamId: team.id.slice(save.id.length + 1) };
}

export function careerView(saveId: string, career: GmCareer, chemistry: number) {
  const trades = getDb().select({ message: events.message }).from(events)
    .where(and(eq(events.saveId, saveId), eq(events.category, "TRADE"), like(events.message, "交易完成%")))
    .orderBy(desc(sql`rowid`)).limit(2).all();
  const { goal, trust, tactics, pending } = career;
  return {
    goal, goalText: goals[goal], trust, chemistry, tactics,
    pending: pending && {
      id: pending.id, title: pending.title, body: pending.body,
      choices: pending.choices.map(({ id, label, effect }) => ({ id, label, effect })),
    },
    news: [...career.news, ...trades.map((t) => t.message)],
    history: history(saveId),
  };
}

export function saveCareer(saveId: string, career: GmCareer, fresh = false) {
  const db = getDb();
  // Other actions (e.g. extending a contract) may have updated phaseState in this transaction.
  const phase = db.select({ state: saves.phaseState }).from(saves).where(eq(saves.id, saveId)).get()?.state;
  db.update(saves).set({
    phaseState: { ...phase, gm: career, ...(fresh ? { injuriesDisabled: false } : {}) },
    ...(fresh ? { godMode: false } : {}), updatedAt: new Date().toISOString(),
  }).where(eq(saves.id, saveId)).run();
}

export function applyChoice(save: SaveRow, career: GmCareer, teamId: string, decisionId: string, choiceId: string,
  extend: (saveId: string, playerId: string, years: number, salary: number) => { extended: boolean }) {
  const pending = career.pending;
  if (!pending || pending.id !== decisionId) return null;
  const choice = pending.choices.find((option) => option.id === choiceId);
  if (!choice) return null;
  const db = getDb();
  const { playerId } = pending;
  if (choice.salary && playerId && !extend(save.id, playerId, 2, choice.salary).extended) {
    throw new Error("球员拒绝了这份续约报价，请重新选择");
  }
  const roster = db.select({ id: players.id, satisfaction: players.satisfaction }).from(players)
    .where(eq(players.teamId, `${save.id}:${teamId}`)).all();
  for (const player of roster) {
    // extendContract already awards the signing bonus to satisfaction.
    const subject = player.id === `${save.id}:${playerId}`;
    if (subject && choice.salary) continue;
    const delta = subject ? choice.mood ?? 0 : choice.room;
    db.update(players).set({ satisfaction: adjust(player.satisfaction, delta) }).where(eq(players.id, player.id)).run();
  }
  if (choice.minutes && playerId) {
    const phase = save.phaseState;
    const rotation = (phase?.rotation ?? {}) as Record<string, RotationConfig>;
    const config = rotation[teamId] ?? { starters: [] };
    rotation[teamId] = { ...config, minutes: { ...config.minutes, [playerId]: choice.minutes } };
    db.update(saves).set({ phaseState: { ...phase, rotation } }).where(eq(saves.id, save.id)).run();
  }
  const before = career.trust;
  career.trust = adjust(before, choice.trust);
  career.tactics = { ...career.tactics, ...choice.tactics };
  career.pending = null;
  const message = `${pending.title} · ${choice.label}。老板信任 ${before} → ${career.trust}。`;
  career.news = [message, ...career.news.slice(0, 5)];
  saveCareer(save.id, career);
  return message;
}
