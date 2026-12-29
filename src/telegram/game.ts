import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, or } from "drizzle-orm";
import { createGameService, type GameService } from "../core";
import { getDb } from "../db";
import { draftPicks, players, games, type PlayerRow } from "../db/schema";
import { askingSalaryFor, extensionTerms } from "../domain/freeagency";
import { assignStarters, placeIntoSlots } from "../domain/positions";
import { CBA } from "../domain/salary";
import type { LeagueState } from "../domain/sim/season";
import type { PlayerRatings, SeasonStatLine } from "../domain/types";
import type { AdvanceScope, TeamPlan, TelegramIntent } from "./intent";
import { advise, planName, signingOffer } from "./assistant";
import { bidPage, loadPage, packagePage, dynastyCard, home, playerPage, readPage, signPage, detail, read, type Screen, type Button } from "./screens";
import { matchReport } from "./matches";
import { money, norm, resolvePlayer, shortId, TEAM_NAMES } from "./players";
import { market, tradeDesk } from "./trade-desk";

export interface TelegramPlayer {
  id: string;
  name: string;
  position: string;
  secondPosition?: string | null;
  overall: number;
  potential: number | null;
  age: number;
  status: string;
  salary: number;
  yearsLeft: number;
  teamId: string | null;
  injured: boolean;
  injury?: string;
  morale: number;
  ratings: PlayerRatings;
  bird?: boolean;
  option?: boolean;
  noTrade?: boolean;
  extension?: ReturnType<typeof extensionTerms>;
  stamina: number;
  stats?: SeasonStatLine;
}

export type TelegramPick = ReturnType<GameService["getTeamAssets"]>["picks"][number] & { holderTeamId: string };
export type Negotiation = ReturnType<GameService["listTradeNegotiations"]>[number];
type GmState = ReturnType<GameService["getGmState"]>;

export interface TelegramSnapshot {
  saveId: string;
  team: { abbr: string; name: string; city: string; wins: number; losses: number; conference: "EAST" | "WEST"; rank: number };
  season: number;
  date: string;
  phase: string;
  godMode: boolean;
  injuriesDisabled: boolean;
  gm: GmState;
  plan: TeamPlan;
  cap: ReturnType<GameService["getTeamAssets"]>["cap"];
  roster: TelegramPlayer[];
  starters: TelegramPlayer[];
  minutes: Record<string, number>;
  picks: TelegramPick[];
  freeAgents: TelegramPlayer[];
  prospects: ReturnType<GameService["getScoutingBoard"]>["prospects"];
  workouts: number;
  draftYear: number;
  packages: ReturnType<GameService["getDraftPackages"]>;
  legends: ReturnType<GameService["getRingOfHonor"]>;
  market: ReturnType<GameService["getFaMarket"]>;
  coaching: ReturnType<GameService["getCoaching"]>;
  offers: ReturnType<GameService["listInboundOffers"]>;
  sheets: ReturnType<GameService["listOfferSheets"]>;
  events: { at: string; category: string; message: string }[];
  teams: { abbr: string; city: string; name: string }[];
  draft: { nextPick: number | null; myNextPick: number | null; order: ReturnType<GameService["getDraftOrder"]>; currentPickId?: string } | null;
  series: NonNullable<LeagueState["playoffs"]>["series"];
  form: ("W" | "L")[];
  league: TelegramPlayer[];
  allPicks: TelegramPick[];
}

export interface TelegramGameOptions {
  service?: GameService;
  statePath?: string;
  seed?: number;
}

interface ChatState {
  saveId?: string;
  lastGameId?: string;
  lastUpdateId?: number;
  plans?: Record<string, TeamPlan>;
}

function playerView(row: PlayerRow, season: number, teamId: string): TelegramPlayer {
  const free = row.status === "FREE_AGENT";
  const salary = free ? askingSalaryFor(row.contract, row.yearsPro, row.ratings.overall, row.age, season) : row.contract.years[0]?.salary ?? 0;
  return {
    id: shortId(row.id), name: row.name, position: row.position, secondPosition: row.secondPosition,
    stats: row.seasonStats.find((line) => line.season === season && line.g > 0 && line.teamAbbr !== "N/A")
      ?? row.careerStats.find((line) => line.season === season - 1 && line.g > 0),
    overall: row.ratings.overall, potential: row.ratings.potential, ratings: row.ratings, age: row.age,
    salary, yearsLeft: row.contract.years.length, teamId: row.teamId ? shortId(row.teamId) : null,
    status: row.status, injured: (row.injury?.weeksRemaining ?? 0) > 0 || row.status === "INJURED",
    injury: row.injury ? `${row.injury.description} · ${row.injury.weeksRemaining} 周` : undefined,
    stamina: Math.round(row.stamina * 100), morale: Math.round(row.satisfaction), bird: free && row.lastTeamId === teamId, noTrade: row.contract.noTrade,
  };
}

function draftState(service: GameService, saveId: string, season: number, abbr: string, picks: TelegramPick[]) {
  const order = service.getDraftOrder(saveId);
  const done = picks.filter((p) => p.year === season - 1 && p.status === "EXERCISED").length;
  const next = order[done];
  const mine = order.findIndex((slot, i) => i >= done && slot.holderTeamId === abbr);
  const current = next && picks.find((p) => p.status === "OWNED" && p.year === season - 1 && p.round === next.round
    && p.holderTeamId === abbr && p.originalTeamId === (next.originalTeamId ?? next.holderTeamId));
  return { order, nextPick: next ? done + 1 : null, myNextPick: mine < 0 ? null : mine + 1, currentPickId: current?.id };
}

function advanceMode(s: TelegramSnapshot, scope: AdvanceScope): Parameters<GameService["advanceGm"]>[1] {
  if (s.phase === "FREE_AGENCY" && (scope === "DAY" || scope === "AUTO")) return "DAY";
  if (s.phase === "PLAYOFFS") {
    if (scope === "AUTO" || scope === "PLAYOFF_ROUND") return "PLAYOFF_ROUND";
    if (scope === "PLAYOFFS" || scope === "NEXT_GAME") return scope;
    throw new Error("季后赛请选择下一场或打一轮。");
  }
  if (s.phase !== "REGULAR_SEASON") throw new Error("请先处理休赛期事务。");
  if (scope === "PLAYOFFS" || scope === "PLAYOFF_ROUND") throw new Error("季后赛尚未开始。");
  if (scope === "DEADLINE" || (scope === "REGULAR_SEASON" && s.date < `${s.season}-02-06`)) return "TRADE_DEADLINE";
  return scope === "AUTO" ? "MONTH" : scope;
}

export class TelegramGame {
  readonly service: GameService;
  readonly statePath: string;
  private readonly seed?: number;

  constructor(options: TelegramGameOptions = {}) {
    this.service = options.service ?? createGameService();
    this.statePath = options.statePath ?? process.env.NBA2K_TELEGRAM_STATE_PATH ?? path.join(process.cwd(), "data", "telegram-state.json");
    this.seed = options.seed;
  }

  private readState(file = this.statePath): ChatState {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error("无法读取本地会话，已暂停写入。");
    }
  }

  private updateState(patch: ChatState) {
    const next = { ...this.readState(), ...patch, at: new Date().toISOString() };
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const temp = this.statePath + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(next) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.statePath);
  }

  currentSaveId() {
    const current = this.readState().saveId;
    if (current && this.service.getSave(current)) return current;
    const legacy = this.readState(path.join(path.dirname(this.statePath), "mcp-current.json")).saveId;
    const id = legacy && this.service.getSave(legacy) ? legacy : this.service.listSaves()[0]?.id;
    if (id) this.updateState({ saveId: id });
    return id ?? null;
  }

  requireSaveId() {
    const id = this.currentSaveId();
    if (!id) throw new Error("请先发送 /nba 选择球队。");
    return id;
  }

  shouldProcessUpdate(updateId: number) {
    const last = this.readState().lastUpdateId;
    return last === undefined || updateId > last;
  }

  markUpdateProcessed(updateId: number) {
    this.updateState({ lastUpdateId: updateId });
  }

  async createSave(input: string) {
    const value = norm(input);
    const teamId = Object.entries(TEAM_NAMES).find(([abbr, name]) => norm(abbr) === value || norm(name) === value)?.[0];
    if (!teamId) throw new Error(`找不到球队「${input}」，请使用球队缩写。`);
    const { saveId } = await this.service.createSave({ name: `Telegram-${teamId}-${Date.now()}`, teamId, seed: this.seed });
    try {
      this.service.startGmCareer(saveId);
      const snapshot = this.snapshot(saveId);
      this.updateState({ saveId, lastGameId: undefined });
      return snapshot;
    } catch (error) {
      this.service.deleteSave(saveId);
      throw error;
    }
  }

  snapshot(saveId = this.requireSaveId()): TelegramSnapshot {
    const save = this.service.getSave(saveId);
    if (!save) throw new Error("存档不存在，请重新开档。");
    const db = getDb();
    const ps = this.service.getPhaseState(saveId);
    const teamId = String(ps.userTeamId);
    const abbr = shortId(teamId);
    const overview = this.service.getLeagueOverview(saveId);
    const standings = overview.east.some((t) => t.abbr === abbr) ? overview.east : overview.west;
    const team = standings.find((t) => t.abbr === abbr);
    if (!team) throw new Error("存档缺少执教球队。");
    const roster: TelegramPlayer[] = [];
    const league: TelegramPlayer[] = [];
    const freeAgents: TelegramPlayer[] = [];
    const options = new Set(ps[`toPending:${save.season}`] as string[] | undefined);
    const extended = new Set(ps[`extended:${save.season}`] as string[] | undefined);
    for (const row of db.select().from(players).where(eq(players.saveId, saveId)).all()) {
      if (row.status === "FREE_AGENT") {
        freeAgents.push(playerView(row, save.season, teamId));
      } else if (row.teamId && (row.status === "ACTIVE" || row.status === "INJURED")) {
        const player = playerView(row, save.season, teamId);
        league.push(player);
        if (row.teamId !== teamId) continue;
        player.option = options.has(player.id);
        if (save.phase !== "FREE_AGENCY" && player.yearsLeft >= 1 && player.yearsLeft <= 2 && !extended.has(row.id)) {
          player.extension = extensionTerms(row, save.season);
        }
        roster.push(player);
      }
    }
    const strongest = (a: TelegramPlayer, b: TelegramPlayer) => b.overall - a.overall || a.name.localeCompare(b.name);
    roster.sort(strongest);
    freeAgents.sort(strongest);
    const { prospects, remaining: workouts, year: draftYear } = this.service.getScoutingBoard(saveId);
    const rotation = (ps.rotation as LeagueState["rotation"])?.[abbr];
    const healthy = roster.filter((p) => !p.injured);
    const saved = placeIntoSlots(healthy, rotation?.starters ?? []);
    const starters = (saved.every(Boolean) ? saved : assignStarters(healthy)).filter((p) => p !== null);
    const ledger = db.select().from(draftPicks).where(eq(draftPicks.saveId, saveId)).all().map((p) => ({
      id: shortId(p.id), year: p.year, round: p.round, status: p.status, protection: p.protection,
      originalTeamId: shortId(p.originalTeamId), holderTeamId: shortId(p.holderTeamId),
    })).sort((a, b) => a.year - b.year || a.round - b.round || a.originalTeamId.localeCompare(b.originalTeamId));
    const allPicks = ledger.filter((p) => p.status === "OWNED");
    const recent = db.select({ home: games.homeTeamId, a: games.homeScore, b: games.awayScore }).from(games)
      .where(and(eq(games.saveId, saveId), eq(games.season, save.season), eq(games.status, "FINAL"),
        or(eq(games.homeTeamId, teamId), eq(games.awayTeamId, teamId)))).orderBy(desc(games.date)).limit(10).all();
    const gm = this.service.getGmState(saveId);
    const service = this.service;
    let coaching: TelegramSnapshot["coaching"] | undefined;
    return {
      saveId, season: save.season, date: save.currentDate, phase: save.phase, godMode: save.godMode,
      team: { abbr, city: team.city, name: team.name, wins: team.wins, losses: team.losses,
        conference: team.conference === "EAST" ? "EAST" : "WEST", rank: standings.indexOf(team) + 1 },
      injuriesDisabled: ps.injuriesDisabled !== false, gm, plan: this.readState().plans?.[saveId] ?? gm.goal,
      workouts, draftYear, packages: save.phase === "DRAFT" ? service.getDraftPackages(saveId) : [],
      legends: service.getRingOfHonor(saveId), market: service.getFaMarket(saveId),
      get coaching() { return coaching ??= service.getCoaching(saveId); },
      cap: this.service.getTeamAssets(saveId, abbr).cap, roster, starters, minutes: rotation?.minutes ?? {},
      picks: allPicks.filter((p) => p.holderTeamId === abbr), freeAgents, prospects,
      offers: this.service.listInboundOffers(saveId), sheets: this.service.listOfferSheets(saveId),
      events: this.service.getEvents(saveId, 24).map(({ at, category, message }) => ({ at, category, message })),
      teams: [...overview.east, ...overview.west].map(({ abbr, city, name }) => ({ abbr, city, name })),
      draft: save.phase === "DRAFT" ? draftState(this.service, saveId, save.season, abbr, ledger) : null,
      series: (ps.playoffs as LeagueState["playoffs"])?.series ?? [],
      form: recent.reverse().map((g) => ((g.a! > g.b!) === (g.home === teamId) ? "W" : "L")), league, allPicks,
    };
  }

  async dispatch(intent: TelegramIntent, saveId = this.requireSaveId()) {
    return this.play(intent, this.snapshot(saveId)).text;
  }

  play(intent: TelegramIntent, s = this.snapshot()): Screen {
    const { saveId, gm, team } = s;
    const service = this.service;
    const refresh = (message: string) => home(this.snapshot(saveId), message);
    switch (intent.kind) {
      case "recap": {
        const chat = this.readState();
        const report = matchReport(s, chat.saveId === saveId ? chat.lastGameId : undefined);
        if (!report) return detail("还没有完场比赛。回到总控打完第一场，就能查看双方数据。", []);
        if (intent.box) return detail(report.box, [[["返回战报", { kind: "recap" }]]]);
        return detail(report.recap, [[["全场数据", { kind: "recap", box: true }]]], report.card, report.title);
      }
      case "read":
        if (intent.query === "market") return market(service, s, intent.page);
        if (intent.query === "report") return this.play(advise(s), s);
        return readPage(s, intent.query, intent.page);
      case "unknown":
        return detail(intent.reason ?? "试试「看阵容」或「分析交易方向」。", [[read("副总建议", "report")]]);
      case "advice": {
        const rows = (intent.actions ?? []).map((action) => [action]);
        const goals: TeamPlan[] = ["CONTENDER", "PLAYOFF", "REBUILD"];
        rows.push(goals.map((goal): Button => [`${s.plan === goal ? "✓ " : ""}${planName[goal]}`, { kind: "plan", goal }]));
        return detail(intent.answer, rows);
      }
      case "plan": {
        this.updateState({ plans: { ...this.readState().plans, [saveId]: intent.goal } });
        const updated = { ...s, plan: intent.goal };
        const advice = advise(updated);
        if (intent.goal === "REBUILD") {
          const youth = s.roster.filter((p) => p.age <= 24 && !p.injured).slice(0, 2);
          const develop = youth.length ? `优先给 ${youth.map((p) => p.name).join("、")} 稳定的出场时间。` : "先争取年轻球员和未来选秀权。";
          advice.answer = `已记下年轻化重建。${develop}老板仍会按原定赛季目标考核。\n\n${advice.answer}`;
          advice.actions?.unshift(read("安排年轻人轮换", "tactics"));
        }
        return this.play(advice, updated);
      }
      case "player":
        return playerPage(s, intent);
      case "choose":
        return refresh(service.resolveGmDecision(saveId, intent.decision, intent.choice));
      case "advance": {
        if (gm.pending) return home(s);
        if (s.draft && intent.scope === "AUTO") return this.play({ kind: "draft", action: "advance" }, s);
        const result = service.advanceGm(saveId, advanceMode(s, intent.scope));
        const next = this.snapshot(saveId);
        const games = result.userGames ?? [];
        const wins = games.filter((g) => g.win).length;
        const last = games.at(-1);
        const lines = [games.length ? `本段 ${wins} 胜 ${games.length - wins} 负` : `推进 ${result.days} 天`];
        if (last) {
          lines.push(`${team.abbr} ${last.myScore}–${last.oppScore} ${last.opponent}${last.ot ? " · 加时" : ""}`);
          const scorer = last.topPerformers[0];
          if (scorer) lines.push(`${scorer.name}  ${scorer.pts} 分 · ${scorer.reb} 篮板 · ${scorer.ast} 助攻`);
        }
        if (result.clutch?.length) lines.push("", ...result.clutch);
        if (result.champion) lines.push(`${s.season} 年总冠军  ${result.champion}`);
        if (s.phase === "FREE_AGENCY") lines.push(...result.notes.slice(-2));
        for (const note of result.notes) {
          if (note.startsWith("交易截止日")) lines.push(note.replace("AI 交易", "交易"));
        }
        const view = home(next, lines.join("\n"));
        const playoff = s.phase === "PLAYOFFS";
        const leagueGame = playoff ? result.results.at(-1)?.gameId : undefined;
        const gameId = result.champion ? leagueGame : last?.gameId ?? leagueGame;
        if (gameId) {
          this.updateState({ lastGameId: gameId });
          const report = playoff && matchReport(next, gameId);
          if (report) {
            view.rows.unshift([["全场数据", { kind: "recap", box: true }], read("球队战报", "status")]);
            view.card = report.card;
          }
          if (result.champion) {
            const awards = dynastyCard(next);
            if (awards) {
              if (report) view.highlight = report.card;
              view.card = awards;
            }
          }
        }
        return view;
      }
      case "find":
      case "negotiation":
      case "incoming":
      case "trade":
      case "offer":
      case "counter": {
        const result = tradeDesk(service, s, intent);
        return typeof result === "string" ? refresh(result) : result;
      }
      case "draft": {
        if (!s.draft) throw new Error("选秀夜尚未开始，可先看球探报告。");
        const mine = s.draft.myNextPick === s.draft.nextPick && s.draft.nextPick !== null;
        if (intent.action === "advance" && mine) return readPage(s, "prospects");
        if (intent.action === "pick" && !mine) throw new Error("还没轮到你的签位，先推进到我方顺位。");
        if (intent.action === "pick" && !intent.player) throw new Error("请点选一名新秀。");
        const pick = intent.action === "pick" ? resolvePlayer(s.prospects, intent.player!) : null;
        const selected = service.makeDraftPick(saveId, pick ? { prospectId: pick.id } : { untilUser: true });
        const picks = selected.slice(-3).map((p) => `${p.round === 1 ? "首轮" : "次轮"}第 ${p.pickNumber} 顺位 · ${p.teamId} 选中 ${p.prospect}`);
        return refresh([pick ? "选秀结果" : `已揭晓 ${selected.length} 个签位`, ...picks].join("\n"));
      }
      case "scout": {
        const player = resolvePlayer(s.prospects, intent.player);
        service.scoutProspect(saveId, player.id);
        return playerPage(this.snapshot(saveId), { kind: "player", player: player.id, source: "prospects", page: intent.page });
      }
      case "package":
        if (!intent.confirm) return packagePage(s, intent.id);
        return refresh(service.acceptDraftPackage(saveId, intent.id));
      case "honor": {
        const message = service.honorPlayer(saveId, intent.player, intent.retire);
        const page = readPage(this.snapshot(saveId), "honor");
        page.text = message + "\n\n" + page.text;
        return page;
      }
      case "scheme":
        service.setGmScheme(saveId, intent.scheme);
        return readPage(this.snapshot(saveId), "tactics");
      case "load": {
        const player = resolvePlayer(s.roster, intent.player);
        if (!intent.mode) return loadPage(s, player);
        service.setPlayerLoad(saveId, player.id, intent.mode);
        return readPage(this.snapshot(saveId), "tactics");
      }
      case "tactics":
        service.setGmTactics(saveId, intent.tactics);
        return readPage(this.snapshot(saveId), "tactics");
      case "starter": {
        const player = resolvePlayer(s.roster, intent.player);
        if (intent.slot === undefined) {
          const choices: Button[][] = s.starters.map((p, slot) => [[`替换 ${p.name}`, { ...intent, slot }]]);
          return detail(`让 ${player.name} 进入首发，谁来带替补？`, choices);
        }
        const ids = s.starters.map((p, slot) => slot === intent.slot ? player.id : p.id);
        service.setRotation(saveId, team.abbr, ids, s.minutes);
        return refresh(`${player.name} 进入首发。`);
      }
      case "rotation": {
        if (intent.starters.length !== 5) throw new Error("首发需要正好 5 名球员。");
        const ids = intent.starters.map((name) => resolvePlayer(s.roster, name).id);
        const minutes = Object.fromEntries(Object.entries(intent.minutes ?? {}).map(([name, min]) => {
          if (min < 0 || min > 48) throw new Error("每人上场时间应在 0 到 48 分钟之间。");
          return [resolvePlayer(s.roster, name).id, min];
        }));
        service.setRotation(saveId, team.abbr, ids, minutes);
        return refresh("已调整首发轮换。");
      }
      case "bid": {
        const bid = intent.id ? s.market.bids.find(b => b.id === intent.id) : s.market.bids.length === 1 ? s.market.bids[0] : null;
        if (!bid) return readPage(s, "free_agents");
        if (intent.action === "view") return bidPage(s, bid);
        const result = service.respondFaBid(saveId, bid.id, intent.round ?? bid.round, intent.action);
        return result.bid ? bidPage(this.snapshot(saveId), result.bid, result.message) : refresh(result.message);
      }
      case "sign": {
        if (!intent.player) throw new Error("请写明签约球员姓名。");
        const p = resolvePlayer(s.freeAgents, intent.player);
        if (s.sheets.some((sheet) => shortId(sheet.playerId) === p.id)) return readPage(s, "contracts");
        const existing = s.market.bids.find(bid => bid.playerId === p.id);
        if (existing) return bidPage(s, existing);
        const offer = intent.years === undefined && intent.avgSalary === undefined ? signingOffer(s, p) : intent;
        if (offer.years === undefined || offer.avgSalary === undefined) throw new Error("请同时写明年限和年薪，如「预演 3 年 25M 签下 A」。");
        const args = [saveId, p.id, offer.years, offer.avgSalary, offer.option ?? null] as const;
        if (s.phase === "FREE_AGENCY" && intent.mode === "execute") {
          const result = service.openFaBid(...args);
          return result.bid ? bidPage(this.snapshot(saveId), result.bid, result.message) : refresh(result.message);
        }
        const preview = service.previewFaOffer(...args);
        if (offer.mode === "preview" || !preview.accepted) return signPage(s, p, preview);
        const signed = service.submitFaOffer(...args);
        return refresh(signed.accepted ? `签约成功 · ${p.name}，${offer.years} 年，每年 ${money(offer.avgSalary)}。` : signed.reason ?? "谈判未果。");
      }
      case "extension": {
        const p = resolvePlayer(s.roster, intent.player);
        const ext = p.extension;
        if (!ext) throw new Error("当前合同不在提前续约窗口。");
        const blocked = ext.suggestedSalary > ext.maxSalary;
        const rows: Button[][] = blocked ? [] : [[
          [`续约 2 年 · ${money(ext.suggestedSalary)}/年`, { kind: "engine_action", action: "extend", params: { playerId: p.id, extraYears: 2, avgSalary: ext.suggestedSalary } }],
        ]];
        return detail(`${p.name} · 剩 ${p.yearsLeft} 年\n经纪人底价 ${money(ext.suggestedSalary)}/年，至少 2 年。\n按 140% 规则及个人顶薪，首年最高 ${money(ext.maxSalary)}。${blocked ? "\n上限低于要价，考虑到期后用鸟权留人。" : ""}`, rows);
      }
      case "release": {
        const p = resolvePlayer(s.roster, intent.player);
        const contract = service.getTeamAssets(saveId, team.abbr).contracts.find((c) => c.id === p.id)!;
        const guaranteed = contract.contract.years.reduce((total, y) => total + y.salary, 0);
        return detail(`裁掉 ${p.name} 将留下 ${money(guaranteed)} 保障薪资，本赛季无法回签。`,
          [[["确认裁员", { kind: "engine_action", action: "waive", params: { playerId: p.id } }], read("取消", "roster")]]);
      }
      case "engine_action": {
        const params = intent.params;
        if (intent.action === "start_new_season") {
          if (s.roster.length > CBA.maxRosterSize) return detail(`开幕夜最多 ${CBA.maxRosterSize} 人，请先裁掉 ${s.roster.length - CBA.maxRosterSize} 人。`, [[read("调整名单", "roster")]]);
          if (s.sheets.length || s.roster.some((p) => p.option)) return readPage(s, "contracts");
          service.startNewSeason(saveId);
          return refresh(`${s.season - 1}–${s.season} 赛季揭幕。`);
        }
        if (intent.action === "match_offer") {
          const result = service.respondOfferSheet(saveId, String(params.sheetId), params.match === true);
          return refresh(`${result.player} · ${result.matched ? "已匹配报价留队" : "放弃匹配"}`);
        }
        const p = resolvePlayer(s.roster, String(params.player ?? params.playerId ?? ""));
        if (intent.action === "extend") {
          const result = service.extendContract(saveId, p.id, Number(params.extraYears), Number(params.avgSalary));
          return refresh(result.extended ? `${p.name} 已续约 ${params.extraYears} 年。` : result.reason);
        }
        if (intent.action === "waive") {
          service.waivePlayer(saveId, p.id, { stretch: params.stretch === true });
          return refresh(`已裁掉 ${p.name}。`);
        }
        if (intent.action === "decline_option") service.declineOption(saveId, p.id);
        else service.exerciseOption(saveId, p.id);
        return refresh(`${p.name} · 已${intent.action === "decline_option" ? "放弃" : "执行"}球队选项。`);
      }
      case "god": {
        if (intent.action === "enable" || intent.action === "disable") {
          const result = service.setGodMode(saveId, intent.action === "enable");
          return refresh(result.godMode ? "上帝模式已开启。" : "上帝模式已关闭。");
        }
        if (!s.godMode) return detail("上帝模式当前关闭。", [[read("上帝模式", "god")]]);
        if (intent.action === "set_rating") {
          if (!intent.player || !intent.field || intent.value === undefined) throw new Error("需要球员、属性和目标值。");
          const p = resolvePlayer([...s.league, ...s.freeAgents], intent.player);
          const value = intent.field === "usageTendency" ? intent.value / 100 : intent.value;
          const applied = service.godOp(saveId, "setRating", { playerId: p.id, field: intent.field, value });
          const labels = { overall: "总评", inside: "篮下", finishing: "终结", threePoint: "三分", freeThrow: "罚球", playmaking: "组织",
            rebounding: "篮板", perimeterD: "外防", interiorD: "内防", potential: "潜力", usageTendency: "球权倾向" };
          const actual = intent.field === "usageTendency" ? `${Math.round(Number(applied.value) * 100)}%` : applied.value;
          return refresh(`${p.name} · ${labels[intent.field]} 已调到 ${actual}。`);
        }
        if (intent.action === "undo") {
          service.godOp(saveId, "undo", {});
          return refresh("已撤销上一次上帝操作。");
        }
        if (intent.action === "heal") {
          service.godOp(saveId, "healAllInjuries", {});
          return refresh("全联盟伤病已清除。");
        }
        const enabled = intent.action === "injuries_on";
        service.godOp(saveId, "setNoInjuries", { enabled });
        return refresh(enabled ? "无伤病模式已开启。" : "已恢复伤病。");
      }
    }
  }
}

export function helpText() {
  return [
    "在总控看战报，点球员查看能力卡并询价。想谈价，先试探对方的首轮签，再决定是否加码。",
    "副总听得懂「我要重建」「分析短板」「续约谁」「看约基奇」。",
    "交易可说「预演把 A 换成 B」或「询价 A」。多项筹码用 + 连接，选秀权写 2029 OKC 首轮。",
    "签约可说「预演 3 年 25M 签下 A」。阵容里的球员可以换进首发、提前续约或裁掉。",
    "试试「查薪资空间」「切到五小跑轰」「让库里背靠背轮休」。每届有 5 次试训，选秀夜可打包换签。输入「名宿殿堂」查看退役球衣。",
    "说「继续」推进到决策点，季后赛可以逐场调整。上帝模式默认关闭，输入 /god 查看。",
  ].join("\n\n");
}
