import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createGameService, type GameService } from "../core";
import { getDb } from "../db";
import { draftPicks, players, teams, type PickRow, type PlayerRow } from "../db/schema";
import { capSnapshot } from "../domain/salary";
import type { TradeAsset, TradeParty } from "../domain/types";
import type { AdvanceResult } from "../server/engine";
import type { AdvanceScope, ReadQuery, TelegramIntent } from "./intent";

const PHASE_LABELS: Record<string, string> = {
  REGULAR_SEASON: "常规赛",
  PLAYOFFS: "季后赛",
  DRAFT: "选秀",
  FREE_AGENCY: "自由市场",
  OFFSEASON: "休赛期",
};

const TEAM_NAMES: Record<string, string> = {
  ATL: "老鹰", BOS: "凯尔特人", BKN: "篮网", CHA: "黄蜂", CHI: "公牛", CLE: "骑士", DAL: "独行侠",
  DEN: "掘金", DET: "活塞", GSW: "勇士", HOU: "火箭", IND: "步行者", LAC: "快船", LAL: "湖人",
  MEM: "灰熊", MIA: "热火", MIL: "雄鹿", MIN: "森林狼", NOP: "鹈鹕", NYK: "尼克斯", OKC: "雷霆",
  ORL: "魔术", PHI: "76人", PHX: "太阳", POR: "开拓者", SAC: "国王", SAS: "马刺", TOR: "猛龙",
  UTA: "爵士", WAS: "奇才",
};

const shortId = (value: string) => (value.includes(":") ? value.split(":").slice(1).join(":") : value);
const norm = (value: string) => value.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
const money = (value: number | null | undefined) => value == null ? "—" : `${value.toFixed(1)}M`;
const phaseLabel = (phase: string) => PHASE_LABELS[phase] ?? phase;

export interface TelegramPlayer {
  id: string;
  name: string;
  position: string;
  overall: number;
  potential: number | null;
  age: number;
  status: string;
  salary: number;
  yearsLeft: number;
  teamId: string | null;
  injured: boolean;
}

export interface TelegramPick {
  id: string;
  year: number;
  round: number;
  originalTeamId: string;
  holderTeamId: string;
  protection: unknown;
}

export interface TelegramOffer {
  id: string;
  fromTeam: string;
  gives: string[];
  wants: string[];
  expiresOn?: string;
}

export interface TelegramSnapshot {
  saveId: string;
  team: { abbr: string; name: string; city: string; wins: number; losses: number; phase?: string };
  season: number;
  date: string;
  phase: string;
  godMode: boolean;
  injuriesDisabled: boolean;
  cap: ReturnType<typeof capSnapshot>;
  roster: TelegramPlayer[];
  picks: TelegramPick[];
  freeAgents: TelegramPlayer[];
  prospects: TelegramPlayer[];
  offers: TelegramOffer[];
  events: { at: string; category: string; message: string }[];
  teams: { abbr: string; city: string; name: string }[];
  draft: { nextPick: number | null; myNextPick: number | null } | null;
}

export interface TelegramGameOptions {
  service?: GameService;
  statePath?: string;
}

/** Direct game boundary for the standalone Telegram process. */
export class TelegramGame {
  readonly service: GameService;
  readonly statePath: string;

  constructor(options: TelegramGameOptions = {}) {
    this.service = options.service ?? createGameService();
    this.statePath = options.statePath ?? process.env.NBA2K_TELEGRAM_STATE_PATH ?? path.join(process.cwd(), "data", "telegram-state.json");
  }

  private stateFiles() {
    return [this.statePath, path.join(path.dirname(this.statePath), "mcp-current.json")];
  }

  private readState(): { saveId?: string; lastUpdateId?: number } {
    try {
      return JSON.parse(fs.readFileSync(this.statePath, "utf8")) as { saveId?: string; lastUpdateId?: number };
    } catch {
      return {};
    }
  }

  private readSaveId(): string | null {
    for (const file of this.stateFiles()) {
      try {
        const value = JSON.parse(fs.readFileSync(file, "utf8")) as { saveId?: unknown };
        const saveId = typeof value.saveId === "string" ? value.saveId : null;
        if (saveId && this.service.getSave(saveId)) return saveId;
      } catch {
        // A missing or old state pointer simply means that the bot needs a save.
      }
    }
    const latest = this.service.listSaves()[0];
    if (latest) {
      this.writeSaveId(latest.id);
      return latest.id;
    }
    return null;
  }

  private writeSaveId(saveId: string) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const current = this.readState();
    fs.chmodSync(path.dirname(this.statePath), 0o700);
    fs.writeFileSync(this.statePath, JSON.stringify({ ...current, saveId, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    fs.chmodSync(this.statePath, 0o600);
  }

  clearSavePointer() {
    const current = this.readState();
    delete current.saveId;
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(this.statePath), 0o700);
    fs.writeFileSync(this.statePath, JSON.stringify({ ...current, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    fs.chmodSync(this.statePath, 0o600);
    const legacy = path.join(path.dirname(this.statePath), "mcp-current.json");
    try { fs.unlinkSync(legacy); } catch { /* stale legacy pointer is optional */ }
  }

  /** Telegram update IDs are the only durable transport state we keep. */
  shouldProcessUpdate(updateId: number) {
    const last = this.readState().lastUpdateId;
    return last === undefined || updateId > last;
  }

  markUpdateProcessed(updateId: number) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(this.statePath), 0o700);
    const current = this.readState();
    fs.writeFileSync(this.statePath, JSON.stringify({ ...current, lastUpdateId: updateId, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    fs.chmodSync(this.statePath, 0o600);
  }

  currentSaveId() {
    return this.readSaveId();
  }

  requireSaveId() {
    const saveId = this.readSaveId();
    if (!saveId) throw new Error("还没有存档。发送 /nba，然后选择球队，或直接说“开湖人档”。");
    return saveId;
  }

  async createSave(teamInput: string) {
    const team = this.resolveStaticTeam(teamInput);
    const created = await this.service.createSave({ name: `Telegram-${team}-${Date.now()}`, teamId: team });
    try {
      const snapshot = await this.snapshot(created.saveId);
      this.writeSaveId(created.saveId);
      return snapshot;
    } catch (error) {
      this.service.deleteSave(created.saveId);
      throw error;
    }
  }

  resolveStaticTeam(input: string) {
    const value = norm(input);
    const found = Object.entries(TEAM_NAMES).find(([abbr, name]) => norm(abbr) === value || norm(name) === value);
    if (!found) throw new Error(`找不到球队“${input}”。可以使用球队缩写，例如 LAL、BOS、DEN。`);
    return found[0];
  }

  private resolveTeam(saveId: string, input: string) {
    const value = norm(input);
    const rows = getDb().select().from(teams).where(eq(teams.saveId, saveId)).all();
    const exact = rows.filter((team) => [team.abbr, team.name, team.city, `${team.city}${team.name}`].some((v) => norm(v) === value));
    if (exact.length === 1) return shortId(exact[0].id);
    const loose = rows.filter((team) => [team.abbr, team.name, team.city, `${team.city}${team.name}`].some((v) => norm(v).includes(value) || value.includes(norm(v))));
    if (loose.length === 1) return shortId(loose[0].id);
    if (loose.length > 1) throw new Error(`球队名称不唯一：${loose.map((team) => team.abbr).join("、")}`);
    throw new Error(`找不到球队“${input}”。`);
  }

  private indexes(saveId: string) {
    const db = getDb();
    const playerRows = db.select().from(players).where(eq(players.saveId, saveId)).all();
    const pickRows = db.select().from(draftPicks).where(eq(draftPicks.saveId, saveId)).all();
    return { db, playerRows, pickRows };
  }

  private resolvePlayer(saveId: string, input: string, rows = this.indexes(saveId).playerRows) {
    const value = norm(input);
    const byId = rows.find((player) => shortId(player.id) === input || player.id === input);
    if (byId) return byId;
    const exact = rows.filter((player) => norm(player.name) === value);
    if (exact.length === 1) return exact[0];
    const loose = rows.filter((player) => norm(player.name).includes(value) || value.includes(norm(player.name)));
    if (loose.length === 1) return loose[0];
    if (loose.length > 1) throw new Error(`球员名称不唯一：${loose.slice(0, 8).map((player) => `${player.name}（${shortId(player.id)}）`).join("、")}`);
    throw new Error(`找不到球员“${input}”。`);
  }

  private resolvePick(saveId: string, input: string, rows = this.indexes(saveId).pickRows) {
    const value = norm(input);
    const byId = rows.find((pick) => shortId(pick.id) === input || pick.id === input);
    if (byId) return byId;
    const year = input.match(/20\d{2}/)?.[0];
    const round = /(?:二轮|次轮|r2|round\s*2)/i.test(input) ? 2 : /(?:首轮|一轮|r1|round\s*1)/i.test(input) ? 1 : undefined;
    const team = Object.keys(TEAM_NAMES).find((abbr) => value.includes(norm(abbr)));
    const candidates = rows.filter((pick) =>
      (!year || String(pick.year) === year)
      && (round === undefined || pick.round === round)
      && (!team || shortId(pick.originalTeamId) === team || shortId(pick.holderTeamId) === team),
    );
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      throw new Error(`选秀权不唯一：${candidates.slice(0, 8).map((pick) => `${pick.year}年${pick.round === 1 ? "首轮" : "次轮"}（${shortId(pick.id)}）`).join("、")}`);
    }
    throw new Error(`找不到选秀权“${input}”。`);
  }

  private playerView(row: PlayerRow): TelegramPlayer {
    return {
      id: shortId(row.id),
      name: row.name,
      position: row.position,
      overall: row.ratings.overall,
      potential: row.ratings.potential ?? null,
      age: row.age,
      status: row.status,
      salary: row.contract.years[0]?.salary ?? 0,
      yearsLeft: row.contract.years.length,
      teamId: row.teamId ? shortId(row.teamId) : null,
      injured: Boolean(row.injury && row.injury.weeksRemaining > 0),
    };
  }

  async snapshot(saveId = this.requireSaveId()): Promise<TelegramSnapshot> {
    const save = this.service.getSave(saveId);
    if (!save) throw new Error("当前存档不存在，请重新开档。");
    const phaseState = this.service.getPhaseState(saveId);
    const userTeamFull = String(phaseState.userTeamId ?? "");
    const userTeamId = shortId(userTeamFull);
    const { db, playerRows, pickRows } = this.indexes(saveId);
    const team = db.select().from(teams).where(eq(teams.id, userTeamFull)).get();
    if (!team) throw new Error("当前存档没有找到执教球队。");
    const overview = this.service.getLeagueOverview(saveId);
    const liveTeam = [...overview.east, ...overview.west].find((row) => row.abbr === team.abbr);
    const rosterRows = playerRows.filter((player) => player.teamId === userTeamFull && ["ACTIVE", "INJURED"].includes(player.status));
    const roster = rosterRows.map((player) => this.playerView(player)).sort((a, b) => b.overall - a.overall);
    const pickViews = pickRows.filter((pick) => pick.holderTeamId === userTeamFull && pick.status === "OWNED").map((pick) => ({
      id: shortId(pick.id), year: pick.year, round: pick.round, originalTeamId: shortId(pick.originalTeamId), holderTeamId: shortId(pick.holderTeamId), protection: pick.protection,
    }));
    const cap = this.service.getTeamAssets(saveId, userTeamId).cap;
    const freeAgents = playerRows
      .filter((player) => player.status === "FREE_AGENT")
      .sort((a, b) => b.ratings.overall - a.ratings.overall)
      .slice(0, 18)
      .map((player) => this.playerView(player));
    const prospects = playerRows
      .filter((player) => player.status === "PROSPECT" && (save.phase !== "DRAFT" || player.draftYear === save.season))
      .sort((a, b) => b.ratings.overall - a.ratings.overall)
      .slice(0, 18)
      .map((player) => this.playerView(player));
    const rawOffers = this.service.listInboundOffers(saveId);
    const offers = rawOffers.map((offer) => ({ id: offer.id, fromTeam: offer.fromTeam, gives: offer.giveNames, wants: offer.wantNames, expiresOn: offer.expiresOn }));
    const events = this.service.getEvents(saveId, 8).map((event) => ({ at: event.at, category: event.category, message: event.message }));
    const teamRows = db.select().from(teams).where(eq(teams.saveId, saveId)).all().map((row) => ({ abbr: row.abbr, city: row.city, name: row.name }));
    let draft: TelegramSnapshot["draft"] = null;
    if (save.phase === "DRAFT") {
      const order = this.service.getDraftOrder(saveId);
      const done = pickRows.filter((pick) => pick.year === save.season - 1 && pick.status === "EXERCISED").length;
      const next = order[done];
      const mine = order.find((slot) => slot.holderTeamId === userTeamId && slot.pickNumber > done)?.pickNumber ?? null;
      draft = { nextPick: next?.pickNumber ?? null, myNextPick: mine };
    }
    return {
      saveId,
      team: { abbr: team.abbr, name: team.name, city: team.city, wins: liveTeam?.wins ?? team.wins, losses: liveTeam?.losses ?? team.losses, phase: team.aiPhase },
      season: save.season,
      date: save.currentDate,
      phase: save.phase,
      godMode: save.godMode,
      injuriesDisabled: phaseState.injuriesDisabled !== false,
      cap,
      roster,
      picks: pickViews,
      freeAgents,
      prospects,
      offers,
      events,
      teams: teamRows,
      draft,
    };
  }

  statusText(snapshot: TelegramSnapshot) {
    const lines = [
      `${snapshot.team.city}${snapshot.team.name}｜${snapshot.date}｜${phaseLabel(snapshot.phase)}`,
      `战绩 ${snapshot.team.wins}胜${snapshot.team.losses}负｜总薪资 ${money(snapshot.cap.totalSalary)}｜帽空间 ${money(snapshot.cap.capSpace)}`,
      `阵容 ${snapshot.roster.length} 人｜选秀权 ${snapshot.picks.length} 枚｜待处理报价 ${snapshot.offers.length} 份`,
      `上帝模式：${snapshot.godMode ? "开启" : "关闭"}｜伤病生成：${snapshot.injuriesDisabled ? "关闭" : "开启"}`,
    ];
    if (snapshot.phase === "DRAFT" && snapshot.draft) {
      lines.push(snapshot.draft.nextPick === snapshot.draft.myNextPick ? `当前第 ${snapshot.draft.nextPick} 顺位，轮到你选人` : `当前第 ${snapshot.draft.nextPick ?? "—"} 顺位，你的下一签 ${snapshot.draft.myNextPick ?? "—"}`);
    }
    return lines.join("\n");
  }

  formatRead(snapshot: TelegramSnapshot, query: ReadQuery) {
    if (query === "status") return this.statusText(snapshot);
    if (query === "roster") {
      return [`${snapshot.team.abbr} 阵容`, ...snapshot.roster.map((player, index) =>
        `${index + 1}. ${player.name}｜${player.position}｜${player.overall} OVR｜${player.age}岁｜${money(player.salary)}${player.injured ? "｜伤停" : ""}`)].join("\n");
    }
    if (query === "cap") {
      return [`${snapshot.team.abbr} 薪资`, `总薪资 ${money(snapshot.cap.totalSalary)}`, `帽空间 ${money(snapshot.cap.capSpace)}`,
        `奢侈税线：${snapshot.cap.overTax ? "已超过" : "未超过"}`, `第一土豪线：${snapshot.cap.overFirstApron ? "已超过" : "未超过"}`, `第二土豪线：${snapshot.cap.overSecondApron ? "已超过" : "未超过"}`].join("\n");
    }
    if (query === "picks") {
      return [`${snapshot.team.abbr} 选秀权`, ...snapshot.picks.slice(0, 30).map((pick, index) =>
        `${index + 1}. ${pick.year}年${pick.round === 1 ? "首轮" : "次轮"}｜${shortId(pick.originalTeamId)} 原签｜${shortId(pick.holderTeamId)} 持有`)].join("\n");
    }
    if (query === "events") {
      return ["近期事件", ...(snapshot.events.length ? snapshot.events.map((event) => `${event.at.slice(0, 10)}｜${event.message}`) : ["还没有事件记录。"])].join("\n");
    }
    if (query === "free_agents") {
      return ["自由市场前 18 名", ...snapshot.freeAgents.map((player, index) => `${index + 1}. ${player.name}｜${player.position}｜${player.overall} OVR｜${money(player.salary)}`)].join("\n");
    }
    if (query === "prospects") {
      return ["新秀池", ...snapshot.prospects.map((player, index) => `${index + 1}. ${player.name}｜${player.position}｜${player.overall} OVR｜预估潜力 ${player.potential ?? "未知"}`)].join("\n");
    }
    return this.statusText(snapshot) + "\n\n球队报告暂时收敛为状态、阵容和薪资三块；你可以直接问我短板和交易方向。";
  }

  private tradeAsset(kind: "PLAYER" | "PICK", row: PlayerRow | PickRow): TradeAsset {
    return { kind, id: shortId(row.id) } as TradeAsset;
  }

  private resolveTrade(saveId: string, intent: Extract<TelegramIntent, { kind: "trade" }>) {
    const { playerRows, pickRows } = this.indexes(saveId);
    const save = this.service.getSave(saveId)!;
    const userTeam = shortId(String(this.service.getPhaseState(saveId).userTeamId ?? ""));
    const givePlayers = (intent.givePlayers ?? []).map((input) => this.resolvePlayer(saveId, input, playerRows));
    const receivePlayers = (intent.receivePlayers ?? []).map((input) => this.resolvePlayer(saveId, input, playerRows));
    const givePicks = (intent.givePicks ?? []).map((input) => this.resolvePick(saveId, input, pickRows));
    const receivePicks = (intent.receivePicks ?? []).map((input) => this.resolvePick(saveId, input, pickRows));
    const partnerFromInput = intent.partner ? this.resolveTeam(saveId, intent.partner) : null;
    const receiveOwners = [
      ...receivePlayers.map((player) => player.teamId ? shortId(player.teamId) : null),
      ...receivePicks.map((pick) => shortId(pick.holderTeamId)),
    ].filter((value): value is string => Boolean(value) && value !== userTeam);
    const partner = partnerFromInput ?? receiveOwners[0];
    if (!partner) throw new Error("交易需要对方球队，或至少写出你想得到的球员/选秀权。");
    if (receiveOwners.some((owner) => owner !== partner)) throw new Error("这是一笔两队交易，请把得到的资产限定在同一支对方球队。");
    if (givePlayers.some((player) => player.teamId !== `${saveId}:${userTeam}`)) throw new Error("送出的球员不在你的阵容中。");
    if (givePicks.some((pick) => pick.holderTeamId !== `${saveId}:${userTeam}`)) throw new Error("送出的选秀权不归你持有。");
    if (receivePlayers.some((player) => player.teamId !== `${saveId}:${partner}`)) throw new Error("得到的球员不属于指定对方球队。");
    if (receivePicks.some((pick) => pick.holderTeamId !== `${saveId}:${partner}`)) throw new Error("得到的选秀权不属于指定对方球队。");
    if (!givePlayers.length && !givePicks.length) throw new Error("请说明你要送出的球员或选秀权。");
    if (!receivePlayers.length && !receivePicks.length) throw new Error("请说明你想得到的球员或选秀权。");
    return {
      save,
      parties: [
        { teamId: userTeam, gives: [...givePlayers.map((player) => this.tradeAsset("PLAYER", player)), ...givePicks.map((pick) => this.tradeAsset("PICK", pick))], receives: [...receivePlayers.map((player) => this.tradeAsset("PLAYER", player)), ...receivePicks.map((pick) => this.tradeAsset("PICK", pick))] },
        { teamId: partner, gives: [...receivePlayers.map((player) => this.tradeAsset("PLAYER", player)), ...receivePicks.map((pick) => this.tradeAsset("PICK", pick))], receives: [...givePlayers.map((player) => this.tradeAsset("PLAYER", player)), ...givePicks.map((pick) => this.tradeAsset("PICK", pick))] },
      ] satisfies TradeParty[],
    };
  }

  private formatTradeResult(validation: { legal: boolean; issues?: { severity: string; message: string }[] }, feedback: { verdict?: { feedback?: string; reasons?: string[] } }[] = []) {
    const lines = [validation.legal ? "交易规则预演通过。" : "交易没有通过规则校验。"];
    for (const issue of validation.issues ?? []) lines.push(`${issue.severity === "BLOCKER" ? "阻止" : "提示"}：${issue.message}`);
    for (const item of feedback) {
      if (item.verdict?.feedback) lines.push(`对方经理：${item.verdict.feedback}`);
      if (item.verdict?.reasons?.length) lines.push(`原因：${item.verdict.reasons.join("；")}`);
    }
    return lines.join("\n");
  }

  private async runTrade(saveId: string, intent: Extract<TelegramIntent, { kind: "trade" }>) {
    const resolved = this.resolveTrade(saveId, intent);
    const validation = this.service.validateTradeOnServer(saveId, resolved.parties);
    const feedback = this.service.getAiTradeFeedback(saveId, resolved.parties);
    const preview = this.formatTradeResult(validation, feedback);
    if (intent.mode === "preview") return preview;
    if (!validation.legal && !intent.force) return preview + "\n\n如果你已经开启上帝模式并确实要强制成交，请明确说“强制执行”。";
    const result = intent.force ? this.service.godForceTrade(saveId, resolved.parties) : this.service.executeTrade(saveId, resolved.parties, { note: "Telegram 自然语言指令" });
    if (!result.executed) return this.formatTradeResult(result.validation, result.aiFeedback);
    return `交易已完成。\n${preview}\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  private async runSign(saveId: string, intent: Extract<TelegramIntent, { kind: "sign" }>) {
    if (!intent.player || intent.years === undefined || intent.avgSalary === undefined) {
      return "签约需要明确球员、年限和年薪，例如“预演 3 年 25M 签下某某”。如果只想听建议，直接说“分析自由市场”。";
    }
    const player = this.resolvePlayer(saveId, intent.player);
    const option = intent.option ?? null;
    const preview = this.service.previewFaOffer(saveId, shortId(player.id), Math.round(intent.years), intent.avgSalary, option);
    const lines = [`${preview.player ?? player.name}：${preview.accepted ? "这份合同可接受" : "这份合同不会被接受"}`, `${preview.terms.years} 年，年薪 ${money(preview.terms.avgSalary)}${preview.terms.option === "TO" ? "，末年球队选项" : ""}`, `加盟意愿 ${preview.interest}/100`];
    if (preview.reason) lines.push(`原因：${preview.reason}`);
    if (preview.alternative) lines.push(`预算内可行方案：${preview.alternative.years} 年，年薪 ${money(preview.alternative.avgSalary)}`);
    if (intent.mode === "preview" || !preview.accepted) return lines.join("\n");
    const result = this.service.submitFaOffer(saveId, shortId(player.id), Math.round(intent.years), intent.avgSalary, option);
    lines.push(result.accepted ? "\n合同已提交并接受。" : `\n合同没有成交${result.reason ? `：${result.reason}` : "。"}`);
    return lines.join("\n") + `\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  private async runAdvance(saveId: string, scope: AdvanceScope) {
    const snapshot = await this.snapshot(saveId);
    let mode: Parameters<GameService["advanceSim"]>[1];
    if (scope === "AUTO") {
      if (snapshot.phase === "PLAYOFFS") mode = "PLAYOFF_ROUND";
      else if (snapshot.phase === "REGULAR_SEASON") mode = "MONTH";
      else return "当前阶段需要明确动作。选秀请说“继续选秀”或直接说球员名；自由市场请说“开始新赛季”或具体签约。";
    } else if (scope === "MONTH") mode = "MONTH";
    else if (scope === "DEADLINE") mode = "TRADE_DEADLINE";
    else if (scope === "REGULAR_SEASON") mode = "REGULAR_SEASON";
    else if (scope === "PLAYOFF_ROUND") mode = "PLAYOFF_ROUND";
    else mode = "PLAYOFFS";
    const result = this.service.advanceSim(saveId, mode);
    return this.formatAdvance(result, await this.snapshot(saveId));
  }

  private formatAdvance(result: AdvanceResult, snapshot: TelegramSnapshot) {
    const lines = [`推进 ${result.days} 天，完成 ${result.gamesPlayed} 场比赛。`];
    for (const game of result.userGames ?? []) lines.push(`${game.date} 对 ${game.opponent}：${game.win ? "胜" : "负"} ${game.myScore}-${game.oppScore}`);
    for (const note of result.notes.slice(-5)) lines.push(note);
    if (result.injuries.length) lines.push(`伤病：${result.injuries.map((item) => `${item.name}（${item.weeks}周）`).join("、")}`);
    if (result.phaseChanged) lines.push(`阶段变化：${phaseLabel(result.phaseChanged)}`);
    lines.push("", this.statusText(snapshot));
    return lines.join("\n");
  }

  private async runDraft(saveId: string, intent: Extract<TelegramIntent, { kind: "draft" }>) {
    const snapshot = await this.snapshot(saveId);
    if (snapshot.phase !== "DRAFT") return "当前不在选秀阶段。";
    const prospectId = intent.player ? shortId(this.resolvePlayer(saveId, intent.player).id) : undefined;
    const picked = this.service.makeDraftPick(saveId, { prospectId });
    const labels = picked.map((item) => `第 ${item.pickNumber} 顺位：${item.prospect ?? "跳过"}`).join("；");
    return `选秀已推进。${labels}\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  private async runGod(saveId: string, intent: Extract<TelegramIntent, { kind: "god" }>) {
    if (intent.action === "enable" || intent.action === "disable") {
      const result = this.service.setGodMode(saveId, intent.action === "enable");
      return `${result.godMode ? "上帝模式已开启" : "上帝模式已关闭"}。\n\n${this.statusText(await this.snapshot(saveId))}`;
    }
    const snapshot = await this.snapshot(saveId);
    if (!snapshot.godMode) return "上帝模式当前关闭。请先说“开启上帝模式”，再使用伤病、撤销或强制操作。";
    if (intent.action === "set_rating") {
      if (!intent.player || !intent.field || intent.value === undefined) return "调整能力值需要球员、字段和目标值，例如“把约基奇的三分调到 95”。";
      const playerId = shortId(this.resolvePlayer(saveId, intent.player).id);
      const value = intent.field === "usageTendency" ? intent.value / 100 : intent.value;
      this.service.godOp(saveId, "setRating", { playerId, field: intent.field, value });
      const labels: Record<string, string> = { overall: "综合评分", inside: "篮下", finishing: "终结", threePoint: "三分", freeThrow: "罚球", playmaking: "组织", rebounding: "篮板", perimeterD: "外防", interiorD: "内防", potential: "潜力", usageTendency: "球权倾向" };
      const displayValue = intent.field === "usageTendency" ? `${intent.value}%` : intent.value;
      return `已将 ${intent.player} 的 ${labels[intent.field] ?? intent.field} 调整为 ${displayValue}。\n\n${this.statusText(await this.snapshot(saveId))}`;
    }
    const operations: Record<string, [string, Record<string, unknown>]> = {
      injuries_on: ["setNoInjuries", { enabled: true }],
      injuries_off: ["setNoInjuries", { enabled: false }],
      heal: ["healAllInjuries", {}],
      undo: ["undo", {}],
    };
    const [op, params] = operations[intent.action];
    const result = this.service.godOp(saveId, op, params) as { healed?: number };
    const detail = result.healed !== undefined ? `，处理 ${result.healed} 人` : "";
    return `上帝操作已完成${detail}。\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  private async runOffer(saveId: string, intent: Extract<TelegramIntent, { kind: "offer" }>) {
    const snapshot = await this.snapshot(saveId);
    if (!snapshot.offers.length) return "当前没有待处理的交易报价。";
    let offer = intent.offerId ? snapshot.offers.find((item) => item.id === intent.offerId) : undefined;
    if (!offer && intent.offerId && /^\d+$/.test(intent.offerId)) offer = snapshot.offers[Number(intent.offerId) - 1];
    if (!offer && snapshot.offers.length === 1) offer = snapshot.offers[0];
    if (!offer) return `当前有 ${snapshot.offers.length} 份报价，请说“接受第 1 份报价”或“拒绝第 2 份报价”。`;
    const result = this.service.respondInboundOffer(saveId, offer.id, intent.accept);
    return `${intent.accept ? "已接受" : "已拒绝"} ${offer.fromTeam} 的报价${result.reason ? `：${result.reason}` : "。"}\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  private async runRotation(saveId: string, intent: Extract<TelegramIntent, { kind: "rotation" }>) {
    if (intent.starters.length !== 5) return "首发需要正好 5 名球员。";
    const snapshot = await this.snapshot(saveId);
    const ids = intent.starters.map((input) => shortId(this.resolvePlayer(saveId, input).id));
    this.service.setRotation(saveId, snapshot.team.abbr, ids, intent.minutes);
    return `轮换已更新：${ids.join("、")}。\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  private async runEngineAction(saveId: string, intent: Extract<TelegramIntent, { kind: "engine_action" }>) {
    const params = { ...intent.params };
    const rawPlayer = typeof params.player === "string" ? params.player : typeof params.playerId === "string" ? params.playerId : undefined;
    if (rawPlayer) params.playerId = shortId(this.resolvePlayer(saveId, rawPlayer).id);
    let result: unknown;
    if (intent.action === "start_new_season") result = this.service.startNewSeason(saveId);
    else if (intent.action === "match_offer") result = this.service.respondOfferSheet(saveId, String(params.sheetId), params.match === true);
    else if (intent.action === "waive") result = this.service.waivePlayer(saveId, String(params.playerId), { stretch: params.stretch === true });
    else if (intent.action === "extend") result = this.service.extendContract(saveId, String(params.playerId), Number(params.extraYears), Number(params.avgSalary));
    else if (intent.action === "decline_option") result = this.service.declineOption(saveId, String(params.playerId));
    else result = this.service.exerciseOption(saveId, String(params.playerId));
    return `操作已完成：${JSON.stringify(result, null, 0)}\n\n${this.statusText(await this.snapshot(saveId))}`;
  }

  async dispatch(intent: TelegramIntent, saveId = this.requireSaveId()): Promise<string> {
    if (intent.kind === "read") return this.formatRead(await this.snapshot(saveId), intent.query);
    if (intent.kind === "advice") return intent.answer;
    if (intent.kind === "unknown") return intent.reason ?? "我没有识别出明确动作。你可以说“看阵容”“推进一个月”“分析交易”或直接告诉我想交易谁。";
    if (intent.kind === "advance") return this.runAdvance(saveId, intent.scope);
    if (intent.kind === "trade") return this.runTrade(saveId, intent);
    if (intent.kind === "sign") return this.runSign(saveId, intent);
    if (intent.kind === "draft") return this.runDraft(saveId, intent);
    if (intent.kind === "god") return this.runGod(saveId, intent);
    if (intent.kind === "offer") return this.runOffer(saveId, intent);
    if (intent.kind === "rotation") return this.runRotation(saveId, intent);
    return this.runEngineAction(saveId, intent);
  }
}

export function helpText() {
  return [
    "你可以直接用自然语言玩：",
    "看阵容、看薪资、看选秀权、看事件、看自由市场、看新秀",
    "继续、推进一个月、到交易截止日、打一轮季后赛",
    "分析交易、预演签约、把某某换成某某、选某个新秀",
    "开启上帝模式、关闭上帝模式、把某球员的三分调到 95、无伤病、恢复伤病、撤销上帝操作",
    "",
    "涉及交易或签约时，请写清楚球员、球队、年限和年薪。自由市场结束后说“开始新赛季”。规则由引擎直接裁决。",
  ].join("\n");
}
