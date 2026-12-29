// Trade engine: market model, league rule validation, and AI GM verdicts.
// Deterministic and pure. Rule params come from salary.ts (NBA-SIM CBA v1.2).

import { CBA, capSnapshot, round2, salaryMatching, contractEndSeason, salaryForSeason, type CapSnapshot } from "./salary";
import { rngFor } from "./rng";
import type { PlayerRatings, TradeParty, TradeProposal, TradeRuleIssue, TradeValidation, AiGmVerdict, TeamPhase, Contract, TradeDemand, TradeDemandAsset } from "./types";

export const TRADE_RULES_VERSION = `${CBA.version} / TRADE-RULES v1.1`;

export interface TradePlayer {
  id: string;
  name: string;
  teamId: string | null;
  position: string;
  age: number;
  yearsPro: number;
  ratings: PlayerRatings;
  contract: Contract;
  status: string;
  role: string;
  /** Locker-room mood 0-100; <35 means disgruntled and drags trade value. */
  satisfaction?: number;
}

export interface TradePick {
  id: string;
  year: number;
  round: number;
  originalTeamId: string;
  holderTeamId: string;
  status: string;
  protection: { type: "LOTTERY_TOP_X" | "NONE"; x: number | null; yearShift: number } | null;
}

export interface TradeTeam {
  id: string;
  abbr: string;
  players: TradePlayer[];
  picks: TradePick[];
  aiPhase: TeamPhase;
  aiRisk: number;
  /** Dead cap from waived players (current-season hit), counts toward cap status. */
  deadMoney?: number;
}

export type TradePosture = "WIN_NOW" | "BALANCED" | "LOW_COST" | "ASSET_ACCUMULATION";

export interface TradeStrategy {
  posture: TradePosture;
  description: string;
  pickMultiplier: number;
  youthMultiplier: number;
  veteranMultiplier: number;
  protectsYoungCore: boolean;
}

/** Translate a phase into the assets that team actually wants to move. */
export function tradeStrategyFor(team: TradeTeam): TradeStrategy {
  switch (team.aiPhase) {
    case "CONTENDER":
      return {
        posture: "WIN_NOW",
        description: "争冠队：愿意用未来首轮和到期合同换即战力，但保护核心和年轻高潜",
        pickMultiplier: 0.78,
        youthMultiplier: 0.9,
        veteranMultiplier: 1.12,
        protectsYoungCore: true,
      };
    case "PLAYOFF":
      return {
        posture: "BALANCED",
        description: "季后赛队：补明确短板，最多有限透支首轮，保持轮换弹性",
        pickMultiplier: 1,
        youthMultiplier: 1,
        veteranMultiplier: 1,
        protectsYoungCore: true,
      };
    case "BUBBLE":
      return {
        posture: "LOW_COST",
        description: "附加赛边缘队：优先低成本轮换和可控合同，不为短期胜场重押未来",
        pickMultiplier: 1.16,
        youthMultiplier: 1.12,
        veteranMultiplier: 0.9,
        protectsYoungCore: true,
      };
    case "REBUILD":
      return {
        posture: "ASSET_ACCUMULATION",
        description: "重建队：出售老将和到期合同，索要年轻人、首轮签和薪资空间",
        pickMultiplier: 1.55,
        youthMultiplier: 1.3,
        veteranMultiplier: 0.72,
        protectsYoungCore: true,
      };
  }
}

export interface Valuation {
  kind: "PLAYER" | "PICK";
  id: string;
  name: string;
  value: number; // abstract trade value points
  breakdown: string[];
}

/** Age curve multiplier: value peaks ~25-27. */
export function ageMultiplier(age: number): number {
  if (age <= 21) return 1.08;
  if (age <= 24) return 1.12;
  if (age <= 27) return 1.05;
  if (age <= 30) return 0.92;
  if (age <= 33) return 0.72;
  return 0.5;
}

/**
 * Need premium (需求溢价): how much MORE a team is willing to value an
 * incoming player. Two components:
 *  - 球星溢价: 70+ 天赋是稀缺品，争冠/季后赛球队愿意「多换一」付出更完整的回报包
 *    高于球星单卡的包（与现实联盟一致）；
 *  - 位置需求溢价: 补强薄弱位置的加价。
 * 边缘球员（overall < 60）无任何溢价，防止垃圾合同被炒高。球星溢价封顶 +100%，
 * 位置溢价封顶 +25%。
 */
export function needPremium(team: TradeTeam, p: TradePlayer): number {
  const isStar = p.role === "STAR" || p.ratings.overall >= 84;
  if (!isStar && p.ratings.overall < 74) return 0;
  let premium = 0;
  if (isStar) {
    premium +=
      team.aiPhase === "CONTENDER" ? 0.9 : team.aiPhase === "PLAYOFF" ? 0.7 : team.aiPhase === "BUBBLE" ? 0.45 : 0.25;
  }
  const atPos = team.players.filter((x) => x.position === p.position);
  const best = atPos.reduce((a, x) => Math.max(a, x.ratings.overall), 0);
  if (atPos.length <= 2) premium += 0.1; // thin position
  if (p.ratings.overall > best + 5) premium += 0.15; // clear upgrade over incumbent
  else if (p.ratings.overall > best) premium += 0.06;
  return Math.min(isStar ? 1.0 : 0.25, premium);
}

export function playerValue(p: TradePlayer, season: number): Valuation {
  const r = p.ratings;
  const base = Math.pow(Math.max(0, r.overall - 58), 1.55);
  let v = base * 0.9;
  if (r.potential != null && p.age <= 24) {
    v += Math.max(0, r.potential - r.overall) * 2.4; // upside premium
  }
  v *= ageMultiplier(p.age);

  // Contract value: cheap production is worth more; albatross discounts.
  const salary = salaryForSeason(p.contract, 0);
  const productionPerM = salary > 0 ? (r.overall - 65) / salary : 2;
  let contractNote = "";
  if (productionPerM < 0.15) {
    v *= 0.85;
    contractNote = `合同偏贵（${salary.toFixed(1)}M/赛季，评分 ${r.overall}）降低交易吸引力`;
  } else if (productionPerM > 0.8) {
    v *= 1.12;
    contractNote = `高性价比合同（${salary.toFixed(1)}M/赛季）提升交易吸引力`;
  }
  const yearsLeft = Math.max(0, contractEndSeason(p.contract) - season);
  if (yearsLeft === 0) {
    v *= 0.8;
    contractNote = "到期合同（回报条件打折但方便清空间）";
  }
  if (p.contract.noTrade) v *= 0.7;

  // Disgruntled discount: the whole league knows an unhappy star wants out —
  // his team loses leverage (Harden/Simmons/Durant precedents). Symmetric:
  // works against the user's asks AND makes AI malcontents gettable.
  if ((p.satisfaction ?? 70) < 35) v *= 0.8;

  const breakdown = [
    `基础：评分 ${r.overall} → ${base.toFixed(1)} 点`,
    r.potential != null && p.age <= 24 ? `潜力加成：上限 ${r.potential} → +${(Math.max(0, r.potential - r.overall) * 2.4).toFixed(1)}` : null,
    `年龄系数 ×${ageMultiplier(p.age).toFixed(2)}（${p.age} 岁）`,
    contractNote || `合同 ${salary.toFixed(1)}M，剩余 ${yearsLeft} 年`,
    p.contract.noTrade ? "含不可交易条款" : null,
    (p.satisfaction ?? 70) < 35 ? `士气低落（${p.satisfaction}），逼宫折价 ×0.8` : null,
  ].filter(Boolean) as string[];

  return { kind: "PLAYER", id: p.id, name: p.name, value: round2(v), breakdown };
}

export function pickValue(pick: TradePick, season: number): Valuation {
  // Anchored to real NBA prices: an unprotected 1st is worth roughly a solid
  // starter (~36 value points ≈ overall-79 player). The old 14-point price
  // let superstars (~190) move for a pick plus fillers — pure fiction.
  let v = pick.round === 1 ? 36 : 9;
  const breakdown = [`${pick.round === 1 ? "首轮" : "次轮"} ${pick.year} 年签基础 ${v} 点`];
  if (pick.year - season >= 4) {
    v *= 0.85;
    breakdown.push("远期签打折 ×0.85");
  }
  if (pick.protection && pick.protection.type === "LOTTERY_TOP_X" && pick.protection.x) {
    v *= 0.85;
    breakdown.push(`前 ${pick.protection.x} 保护 ×0.85`);
  }
  breakdown.push("选秀权条件由顺位区间、年份与保护条款决定");
  return { kind: "PICK", id: pick.id, name: `${pick.year} ${pick.round === 1 ? "首轮" : "次轮"}签`, value: round2(v), breakdown };
}

/**
 * Validate a trade against league rules. Supports 2-3 team trades.
 * Rules: roster size 13-15, salary matching bands, no-trade clauses,
 * pick trading horizon, single-appearance,
 * recently-signed restriction (Dec-15 rule: a player signed this season
 * can't be traded until Dec 15).
 */
export function validateTrade(proposal: TradeProposal, teams: TradeTeam[], season: number, now?: { phase?: string; date?: string }): TradeValidation {
  const issues: TradeRuleIssue[] = [];
  const salaryCheck: TradeValidation["salaryCheck"] = [];

  if (proposal.parties.length < 2) {
    issues.push({ code: "PARTIES", severity: "BLOCKER", message: "交易至少需要两支球队" });
  }

  // Global asset registry across all participating teams.
  const playerById = new Map<string, TradePlayer & { ownerTeamId: string }>();
  const pickById = new Map<string, TradePick & { ownerTeamId: string }>();
  for (const t of teams) {
    for (const p of t.players) playerById.set(p.id, { ...p, ownerTeamId: t.id });
    for (const pk of t.picks) pickById.set(pk.id, { ...pk, holderTeamId: t.id, ownerTeamId: t.id });
  }

  // Each asset may be GIVEN by exactly one party (an asset changing hands
  // appears once in `gives` and once in the receiver's `receives`).
  const givenBy = new Map<string, string>();
  for (const party of proposal.parties) {
    for (const asset of party.gives) {
      if (givenBy.has(asset.id)) {
        issues.push({ code: "DUP_ASSET", severity: "BLOCKER", message: `同一资产在交易中被送出两次` });
      }
      givenBy.set(asset.id, party.teamId);
    }
  }
  // Every `receives` entry must correspond to a give from another party.
  for (const party of proposal.parties) {
    for (const asset of party.receives) {
      const from = givenBy.get(asset.id);
      if (!from) {
        issues.push({ code: "ASSET_NOT_IN_TRADE", severity: "BLOCKER", message: `接收的资产没有被任何球队送出（凭空收资产）` });
      } else if (from === party.teamId && proposal.parties.length > 1 && party.gives.some((g) => g.id === asset.id)) {
        // giving to yourself — allowed (pick swap flavor), no issue
      }
    }
  }

  for (const party of proposal.parties) {
    const team = teams.find((t) => t.id === party.teamId);
    if (!team) {
      issues.push({ code: "NO_TEAM", severity: "BLOCKER", message: `球队不存在` });
      continue;
    }
    // Phantom assets: an id that resolves to nothing in the registry (e.g. a
    // FREE_AGENT-status player still listed under a team) must fail loudly —
    // silently dropping it would skip its salary AND its roster slot.
    for (const a of [...party.gives, ...party.receives]) {
      const found = a.kind === "PLAYER" ? playerById.has(a.id) : pickById.has(a.id);
      if (!found) {
        issues.push({ code: "ASSET_NOT_FOUND", severity: "BLOCKER", message: `${team.abbr} 交易中的资产不存在或不可交易（${a.id}）` });
      }
    }

    type RegPlayer = TradePlayer & { ownerTeamId: string };
    type RegPick = TradePick & { ownerTeamId: string };
    const givePlayers = party.gives.filter((a) => a.kind === "PLAYER").map((a) => playerById.get(a.id)).filter((p): p is RegPlayer => !!p);
    const recvPlayers = party.receives.filter((a) => a.kind === "PLAYER").map((a) => playerById.get(a.id)).filter((p): p is RegPlayer => !!p);
    const givePicks = party.gives.filter((a) => a.kind === "PICK").map((a) => pickById.get(a.id)).filter((p): p is RegPick => !!p);

    // Ownership check: you can only trade what you hold.
    for (const p of givePlayers) {
      if (!p || p.ownerTeamId !== party.teamId) issues.push({ code: "NOT_OWNED", severity: "BLOCKER", message: `${team.abbr} 送出的球员不在其阵容中` });
    }
    for (const p of recvPlayers) {
      if (p && p.teamId === null) {
        issues.push({ code: "FA_PLAYER", severity: "BLOCKER", message: `自由球员不能被交易` });
      }
    }
    for (const pk of givePicks) {
      if (pk.status !== "OWNED") {
        issues.push({ code: "PICK_USED", severity: "BLOCKER", message: `${pk.year} 年签已使用，不能再次交易` });
      }
      if (!pk || pk.holderTeamId !== party.teamId) {
        issues.push({ code: "PICK_NOT_OWNED", severity: "BLOCKER", message: `${team.abbr} 送出的选秀权不归其持有` });
      }
    }

    // No-trade clauses
    for (const p of givePlayers) {
      if (p?.contract.noTrade) {
        issues.push({ code: "NO_TRADE_CLAUSE", severity: "BLOCKER", message: `${p.name} 合同含不可交易条款，球员可以否决交易` });
      }
    }

    // Dec-15 rule: a player signed this season is trade-locked until
    // Dec 15 — sign-and-flip is not a real arbitrage. The season label is
    // the ENDING year (2027 = 2026-27 season), so Dec 15 falls in season-1.
    for (const p of givePlayers) {
      if (p && p.contract.signedSeason === season) {
        const locked =
          now?.phase === "FREE_AGENCY" || now?.phase === "DRAFT" ||
          (now?.phase === "REGULAR_SEASON" && (now.date ?? "") < `${season - 1}-12-15`);
        if (locked) {
          issues.push({ code: "RECENTLY_SIGNED", severity: "BLOCKER", message: `${p.name} 本赛季刚签约，12 月 15 日前不可被交易` });
        }
      }
    }

    // Roster size after trade
    const afterSize = team.players.length - givePlayers.length + recvPlayers.length;
    const offseason = now?.phase === "DRAFT" || now?.phase === "FREE_AGENCY";
    const rosterMax = offseason ? CBA.offseasonRosterMax : CBA.maxRosterSize;
    if (afterSize > rosterMax) {
      issues.push({ code: "ROSTER_MAX", severity: "BLOCKER", message: `${team.abbr} 交易后人数 ${afterSize} 超过上限 ${rosterMax}` });
    }
    if (!offseason && afterSize < CBA.minRosterSize) {
      issues.push({ code: "ROSTER_MIN", severity: "BLOCKER", message: `${team.abbr} 交易后人数 ${afterSize} 低于下限 ${CBA.minRosterSize}` });
    }

    // Salary matching
    const outgoing = givePlayers.reduce((a, p) => a + salaryForSeason(p.contract, 0), 0);
    const incoming = recvPlayers.reduce((a, p) => a + salaryForSeason(p.contract, 0), 0);
    const snap = capSnapshot(team.players.map((p) => ({ contract: p.contract })), team.players.length, team.deadMoney ?? 0, season);
    const check = salaryMatching(outgoing, incoming, snap);
    salaryCheck.push({ partyTeamId: team.id, incoming: round2(incoming), outgoing: round2(outgoing), band: check.band, ok: check.ok });
    if (!check.ok) {
      issues.push({ code: "SALARY_MATCH", severity: "BLOCKER", message: `${team.abbr} 薪资配平失败：送出 ${outgoing.toFixed(2)}M，接收 ${incoming.toFixed(2)}M（${check.band}）` });
    }

    // Second-apron aggregation ban: over the second apron a team cannot
    // combine multiple player salaries in one deal (1-for-2 is fine — the
    // ban is on AGGREGATING outgoing salaries to match a bigger contract).
    if (snap.overSecondApron && givePlayers.length > 1) {
      issues.push({ code: "APRON_AGGREGATION", severity: "BLOCKER", message: `${team.abbr} 超第二土豪线：不得在交易中打包送出多名球员` });
    }

    for (const pk of givePicks) {
      if (pk.year > season + CBA.pickTradeYears) {
        issues.push({ code: "PICK_WINDOW", severity: "BLOCKER", message: `选秀权最多交易未来 ${CBA.pickTradeYears} 年内的签` });
      }
    }

    // Picks given away must remain count >= 0; nothing else.
  }

  // Trade window: closed during playoffs and after the Feb-6 in-season
  // deadline. Kept inside the domain validator so every caller (execute,
  // offer generation, inbound offers) sees the same WINDOW blocker.
  if (now?.phase === "PLAYOFFS") {
    issues.push({ code: "WINDOW", severity: "BLOCKER", message: "季后赛期间交易窗口关闭" });
  } else if (now?.phase === "REGULAR_SEASON" && (now.date ?? "") > `${season}-02-06`) {
    issues.push({ code: "WINDOW", severity: "BLOCKER", message: "交易截止日已过（2 月 6 日），本赛季交易窗口关闭" });
  }
  return { legal: issues.every((i) => i.severity !== "BLOCKER"), issues, salaryCheck };
}

/** AI GM verdict: pure value + needs based; returns accept/reject with reasons. */
export function aiEvaluateTrade(
  party: TradeParty, // this AI team's perspective
  proposal: TradeProposal,
  teams: TradeTeam[],
  season: number,
  now?: { phase?: string; date?: string },
): AiGmVerdict {
  const team = teams.find((t) => t.id === party.teamId);
  if (!team) return { accept: false, valueDelta: 0, feedback: "评估失败：球队数据缺失", reasons: [] };
  const strategy = tradeStrategyFor(team);

  const findPlayerGlobally = (id: string): TradePlayer | undefined => {
    for (const t of teams) {
      const p = t.players.find((x) => x.id === id);
      if (p) return p;
    }
    return undefined;
  };
  const findPickGlobally = (id: string): TradePick | undefined => {
    for (const t of teams) {
      const pk = t.picks.find((x) => x.id === id);
      if (pk) return pk;
    }
    return undefined;
  };

  const incoming = party.receives.map((a) => {
    if (a.kind === "PLAYER") {
      const p = findPlayerGlobally(a.id);
      if (!p) return { name: `?(${a.id})`, value: 0, breakdown: [] as string[] };
      const base = playerValue(p, season);
      const premium = needPremium(team, p);
      const ageMultiplier = p.age <= 24 ? strategy.youthMultiplier : p.age >= 28 ? strategy.veteranMultiplier : 1;
      const strategicValue = round2(base.value * ageMultiplier);
      if (premium > 0) {
        return {
          name: base.name,
          value: round2(strategicValue * (1 + premium)),
          breakdown: [...base.breakdown, `球队方向调整 ×${ageMultiplier.toFixed(2)}`, `位置需求溢价 +${Math.round(premium * 100)}%（${team.abbr} 需要他）`],
        };
      }
      return { ...base, value: strategicValue, breakdown: [...base.breakdown, `球队方向调整 ×${ageMultiplier.toFixed(2)}`] };
    }
    const pk = findPickGlobally(a.id);
    if (!pk) return { name: `?(${a.id})`, value: 0, breakdown: [] as string[] };
    const base = pickValue(pk, season);
    return { ...base, value: round2(base.value * strategy.pickMultiplier), breakdown: [...base.breakdown, `${strategy.description}：选秀权估值 ×${strategy.pickMultiplier}`] };
  });
  const outgoing = party.gives.map((a) => {
    if (a.kind === "PLAYER") {
      const p = team.players.find((x) => x.id === a.id);
      return p ? playerValue(p, season) : { name: `?(${a.id})`, value: 0, breakdown: [] as string[] };
    }
    const pk = team.picks.find((x) => x.id === a.id);
    return pk ? pickValue(pk, season) : { name: `?(${a.id})`, value: 0, breakdown: [] as string[] };
  });

  const inV = incoming.reduce((a, v) => a + v.value, 0);
  const outV = outgoing.reduce((a, v) => a + v.value, 0);
  const delta = round2(inV - outV);
  const reasons: string[] = [];

  const incomingPlayers = party.receives
    .filter((a): a is Extract<typeof a, { kind: "PLAYER" }> => a.kind === "PLAYER")
    .map((a) => findPlayerGlobally(a.id))
    .filter((p): p is TradePlayer => !!p);
  const outgoingPlayers = party.gives
    .filter((a): a is Extract<typeof a, { kind: "PLAYER" }> => a.kind === "PLAYER")
    .map((a) => team.players.find((p) => p.id === a.id))
    .filter((p): p is TradePlayer => !!p);
  const incomingSalary = round2(incomingPlayers.reduce((sum, p) => sum + salaryForSeason(p.contract, 0), 0));
  const outgoingSalary = round2(outgoingPlayers.reduce((sum, p) => sum + salaryForSeason(p.contract, 0), 0));
  const incomingFuture = incomingPlayers.some((p) => p.age <= 24 && p.ratings.overall >= 70) || party.receives.some((a) => a.kind === "PICK");
  const incomingCurrent = incomingPlayers.some((p) => p.age >= 26 && p.ratings.overall >= 76);
  const outgoingYoungCore = outgoingPlayers.filter((p) => p.age <= 24 && p.ratings.overall >= 72 && (p.satisfaction ?? 70) >= 35);
  const outgoingFirsts = party.gives.filter((a) => a.kind === "PICK").filter((a) => team.picks.find((p) => p.id === a.id)?.round === 1).length;
  const beforeCap = capSnapshot(
    team.players.map((p) => ({ contract: p.contract })),
    team.players.length,
    team.deadMoney ?? 0,
    season,
  );
  const afterPlayers = [...team.players.filter((p) => !outgoingPlayers.some((out) => out.id === p.id)), ...incomingPlayers];
  const afterCap = capSnapshot(
    afterPlayers.map((p) => ({ contract: p.contract })),
    afterPlayers.length,
    team.deadMoney ?? 0,
    season,
  );
  const salaryFlags: string[] = [];
  if (!beforeCap.overTax && afterCap.overTax) salaryFlags.push("交易后进入奢侈税区");
  if (!beforeCap.overFirstApron && afterCap.overFirstApron) salaryFlags.push("交易后越过第一土豪线");
  if (!beforeCap.overSecondApron && afterCap.overSecondApron) salaryFlags.push("交易后越过第二土豪线");
  if (afterCap.overSecondApron) salaryFlags.push("第二土豪线球队不能用聚合薪资放大交易");

  const positionNeeds = (["PG", "SG", "SF", "PF", "C"] as const).filter((position) => {
    const count = afterPlayers.filter((p) => p.position === position).length;
    return count <= 2 && incomingPlayers.some((p) => p.position === position);
  });
  if (positionNeeds.length) reasons.push(`交易后 ${positionNeeds.join("、")} 仍是薄弱位置`);
  if (salaryFlags.length) reasons.push(...salaryFlags);

  for (const v of incoming) reasons.push(`对方收到 ${v.name}`);
  for (const v of outgoing) reasons.push(`对方送出 ${v.name}`);

  // Phase-based tolerance: contenders accept smaller wins; rebuilders hoard picks.
  const threshold =
    strategy.posture === "WIN_NOW" ? -1 : strategy.posture === "BALANCED" ? 0 : strategy.posture === "LOW_COST" ? 2 : 5;
  // Risk tolerance shifts threshold slightly.
  let tol = threshold - (team.aiRisk - 0.5) * 4;

  // Franchise-player surcharge: a team giving up a genuine star without
  // getting one back demands real overpayment — picks + youngs at par isn't
  // how superstars move. Scaled to how good the outgoing star is.
  const outStar = Math.max(0, ...party.gives.filter((a) => a.kind === "PLAYER").map((a) => findPlayerGlobally(a.id)?.ratings.overall ?? 0));
  const inStar = Math.max(0, ...party.receives.filter((a) => a.kind === "PLAYER").map((a) => findPlayerGlobally(a.id)?.ratings.overall ?? 0));
  if (outStar >= 84 && inStar < outStar) {
    tol += outStar >= 88 ? 16 : 9;
    reasons.push(`送出 ${outStar} 评分球星，对方要求明显高于普通回报`);
  }
  if (strategy.posture === "ASSET_ACCUMULATION" && outgoingYoungCore.length > 0 && !inStar) {
    tol += 8;
    reasons.push("重建队不会轻易送走年轻核心，除非回报包含球星");
  }
  if (strategy.posture === "ASSET_ACCUMULATION" && outgoingFirsts > 0 && !inStar) {
    tol += 6;
    reasons.push("重建队要囤首轮，不会用未来签换普通即战力");
  }
  if (strategy.posture === "WIN_NOW" && !incomingCurrent && outgoingPlayers.some((p) => p.ratings.overall >= 78)) {
    tol += 5;
    reasons.push("争冠队希望换回能立即进入主力轮换的球员。");
  }
  if (strategy.posture === "ASSET_ACCUMULATION" && outgoingPlayers.some((p) => p.age >= 27) && !incomingFuture) {
    tol += 7;
    reasons.push("出售老将的重建队需要年轻人或未来选秀权");
  }
  const accept = delta >= tol;

  const userParty = proposal.parties.find((p) => p.teamId !== party.teamId);
  const userTeam = userParty ? teams.find((t) => t.id === userParty.teamId) : undefined;
  const alreadyOffered = new Set((userParty?.gives ?? []).map((a) => a.id));
  const labelAsset = (asset: { kind: "PLAYER" | "PICK"; id: string }, owner: TradeTeam): string => {
    if (asset.kind === "PLAYER") return owner.players.find((p) => p.id === asset.id)?.name ?? asset.id;
    const pick = owner.picks.find((p) => p.id === asset.id);
    return pick ? `${pick.year} 年${pick.round === 1 ? "首轮" : "次轮"}签` : asset.id;
  };
  const demandAssets: TradeDemandAsset[] = [];
  if (!accept && userTeam) {
    const legalAddition = (assets: { kind: "PLAYER" | "PICK"; id: string }[]) => validateTrade({
      ...proposal,
      parties: proposal.parties.map((p) => ({
        ...p,
        gives: p.teamId === userTeam.id ? [...p.gives, ...assets] : p.gives,
        receives: p.teamId === team.id ? [...p.receives, ...assets] : p.receives,
      })),
    }, teams, season, now).legal;
    const availablePicks = userTeam.picks
      .filter((p) => p.status === "OWNED" && !alreadyOffered.has(p.id) && legalAddition([{ kind: "PICK", id: p.id }]))
      .sort((a, b) => (a.round - b.round) || (a.year - b.year));
    const availablePlayers = userTeam.players
      .filter((p) => !p.contract.noTrade && !alreadyOffered.has(p.id) && legalAddition([{ kind: "PLAYER", id: p.id }]))
      .sort((a, b) => {
        const aYouth = a.age <= 25 ? 8 : 0;
        const bYouth = b.age <= 25 ? 8 : 0;
        const aPotential = a.ratings.potential ?? a.ratings.overall;
        const bPotential = b.ratings.potential ?? b.ratings.overall;
        return (bYouth + bPotential + b.ratings.overall) - (aYouth + aPotential + a.ratings.overall);
      });
    const preferPick = strategy.posture === "ASSET_ACCUMULATION" || outStar >= 84;
    const chosen = preferPick ? availablePicks[0] : availablePlayers.find((p) => p.role === "STARTER" || p.role === "ROTATION") ?? availablePicks[0];
    if (chosen) {
      demandAssets.push({
        kind: "year" in chosen ? "PICK" : "PLAYER",
        id: chosen.id,
        label: labelAsset({ kind: "year" in chosen ? "PICK" : "PLAYER", id: chosen.id }, userTeam),
      });
    }
    const second = availablePicks.find((p) => !demandAssets.some((a) => a.id === p.id) && legalAddition([...demandAssets, { kind: "PICK", id: p.id }]));
    if (preferPick && second) {
      demandAssets.push({ kind: "PICK", id: second.id, label: labelAsset({ kind: "PICK", id: second.id }, userTeam) });
    }
  }
  const alternatives = demandAssets.length
    ? ["加入 " + demandAssets.map((a) => a.label).join("、") + " 的完整方案已通过交易规则校验，是否接受仍需重新评估"]
    : ["当前没有找到可直接加入的合法资产；需要重组完整包裹或更换交易对象"];
  const demand: TradeDemand | undefined = accept
    ? undefined
    : {
        message: demandAssets.length
          ? `这份报价我们不接受。我们愿意继续谈，但需要你加入 ${demandAssets.map((a) => a.label).join("和")}；如果这几项不方便，请按下面的替代方案调整。`
          : "这份报价我们不接受，当前无法在保持原包裹的情况下给出合法加码条件，请重组包裹或更换目标。",
        requestedAssets: demandAssets,
        alternatives,
      };
  let feedback: string;
  if (accept) {
    feedback = delta > 8 ? "对方经理认为这套条款符合球队计划，可以成交。" : "对方经理认为双方条件基本匹配，可以继续确认。";
    if (strategy.posture === "ASSET_ACCUMULATION" && incoming.some((v) => (v as Valuation).kind === "PICK")) feedback = "重建计划需要选秀权，对方经理愿意推进这笔交易。";
  } else {
    feedback = demand?.message ?? "对方经理暂时不接受这份报价。";
  }
  const counterGuidance = accept ? "对方经理同意当前条款，可以确认成交。" : demand?.message;
  return {
    accept,
    valueDelta: delta,
    feedback,
    reasons,
    teamPhase: team.aiPhase,
    positionNeeds,
    salaryImpact: {
      outgoing: outgoingSalary,
      incoming: incomingSalary,
      delta: round2(incomingSalary - outgoingSalary),
      before: beforeCap.totalSalary,
      after: afterCap.totalSalary,
      capSpaceAfter: afterCap.capSpace,
      flags: salaryFlags,
    },
    counterGuidance,
    demand,
  };
}

// ---------------------------------------------------------------------------
// Offer collection（征集报价）: the user names the package they're sending and
// interested teams come back with concrete counter-packages. Every offer is
// pre-checked against the full rule validator AND the AI GM verdict, so any
// offer shown is legal and acceptable as-is. Deterministic: same assets + same
// seed → identical offers.
// ---------------------------------------------------------------------------

export interface OfferAssetRef {
  kind: "PLAYER" | "PICK";
  id: string;
}

export interface GeneratedOffer {
  teamId: string;
  /** What the responding team sends back. */
  gives: OfferAssetRef[];
  /** User perspective: value received − value given. */
  userNetValue: number;
  /** Responding team perspective (always ≥ threshold since they accept). */
  valueDelta: number;
  verdict: AiGmVerdict;
  interestNotes: string[];
}

const ROLE_EXPENDABILITY: Record<string, number> = { BENCH: 0, ROTATION: 1, SIXTH_MAN: 2, STARTER: 3, STAR: 4, STASH: 0 };

/**
 * A need premium makes a team more willing to pursue a player, but it is not
 * an instruction to hand over an unlimited package.  Historical NBA trades
 * can overpay for a star, yet the return normally stays within a bounded
 * package premium.  Keep the cap explicit so Trade Finder cannot turn the
 * AI's internal need score into a free asset generator.
 */
export const TRADE_FINDER_PREMIUM_CAP = {
  star: 0.35,
  nonStar: 0.18,
} as const;

/** Salary the responding team must send so the matching band passes. */
function minSalaryOut(salaryRecv: number, snap: CapSnapshot): number {
  if (salaryRecv <= 0) return 0;
  if (snap.overSecondApron) return round2(salaryRecv - 0.1);
  const bandMin = snap.overCap && salaryRecv > 9.8 ? round2((salaryRecv - 0.1) / CBA.tradeBand2) : round2((salaryRecv - 0.1) / CBA.tradeBand1);
  if (!snap.overCap) {
    // Under-cap teams can also absorb into space: recv - out <= capSpace + 0.1.
    // The binding minimum is whichever route asks for less outgoing salary —
    // a cap-rich team can take a big contract for almost nothing back.
    const spaceMin = round2(Math.max(0, salaryRecv - Math.max(0, snap.capSpace) - 0.1));
    return Math.min(bandMin, spaceMin);
  }
  return bandMin;
}

export function generateTradeOffers(
  userTeamId: string,
  userPackage: { players: TradePlayer[]; picks: TradePick[] },
  teams: TradeTeam[],
  season: number,
  seed: number,
  maxOffers = 6,
  now?: { phase?: string; date?: string },
): GeneratedOffer[] {
  const userTeam = teams.find((t) => t.id === userTeamId);
  if (!userTeam) return [];
  const userSnap = capSnapshot(userTeam.players.map((p) => ({ contract: p.contract })), userTeam.players.length, userTeam.deadMoney ?? 0, season);
  const assetKey = [...userPackage.players, ...userPackage.picks].map((a) => a.id).sort().join("|");
  const userGives: OfferAssetRef[] = [
    ...userPackage.players.map((p) => ({ kind: "PLAYER" as const, id: p.id })),
    ...userPackage.picks.map((pk) => ({ kind: "PICK" as const, id: pk.id })),
  ];
  const rng = rngFor(seed, `offers:${season}:${userTeamId}:${assetKey}`);

  const offeredVals = [
    ...userPackage.players.map((p) => playerValue(p, season)),
    ...userPackage.picks.map((pk) => pickValue(pk, season)),
  ];
  const offerV = offeredVals.reduce((a, v) => a + v.value, 0);
  if (offerV <= 0) return [];
  const salaryRecv = userPackage.players.reduce((a, p) => a + salaryForSeason(p.contract, 0), 0);
  const inCount = userPackage.players.length;
  const offeredPositions = new Set(userPackage.players.map((p) => p.position));
  const offeredHasStar = userPackage.players.some((p) => p.role === "STAR");

  const offers: GeneratedOffer[] = [];

  for (const team of teams) {
    if (team.id === userTeamId) continue;
    const strategy = tradeStrategyFor(team);
    const snap = capSnapshot(team.players.map((p) => ({ contract: p.contract })), team.players.length, team.deadMoney ?? 0, season);
    const minOut = minSalaryOut(salaryRecv, snap);

    const phaseTol = team.aiPhase === "CONTENDER" ? -2 : team.aiPhase === "PLAYOFF" ? 0 : team.aiPhase === "BUBBLE" ? 2 : 5;
    const tol = phaseTol - (team.aiRisk - 0.5) * 4;
    // The team pays a need premium for the user's players — the same premium
    // aiEvaluateTrade applies, so the builder and the verdict stay consistent.
    const offerVForTeam = round2(
      userPackage.players.reduce((a, p) => a + playerValue(p, season).value * (1 + needPremium(team, p)), 0) +
        userPackage.picks.reduce((a, pk) => a + pickValue(pk, season).value, 0),
    );
    // Need-adjusted value is used for interest, while the package itself is
    // bounded against the unadjusted market value. This keeps offers
    // competitive without making a one-player star package return a star plus
    // multiple premium picks every time.
    const premiumCap = offeredHasStar ? TRADE_FINDER_PREMIUM_CAP.star : TRADE_FINDER_PREMIUM_CAP.nonStar;
    const packageCeiling = round2(offerV * (1 + premiumCap));
    // Phase tolerance can make a team more willing to pay, but it must never
    // lift the user-facing package above the explicit market premium cap.
    const budget = round2(Math.min(packageCeiling, offerVForTeam - tol));
    const premiumPlayer = userPackage.players.find((p) => needPremium(team, p) > 0);

    // On draft night an on-the-clock pick can also fetch future capital.
    if (now?.phase === "DRAFT" && !inCount && userPackage.picks.some((p) => p.year === season - 1)) {
      const future = team.picks.filter((p) => p.status === "OWNED" && p.year >= season)
        .map((pick) => ({ pick, value: pickValue(pick, season).value }))
        .filter(({ value }) => value <= packageCeiling)
        .sort((a, b) => b.value - a.value || a.pick.year - b.pick.year);
      let swap: GeneratedOffer | undefined;
      for (const { pick, value } of future) {
        const gives: OfferAssetRef[] = [{ kind: "PICK", id: pick.id }];
        const parties = [
          { teamId: userTeamId, gives: userGives, receives: gives },
          { teamId: team.id, gives, receives: userGives },
        ];
        const proposal = { saveId: "offers", parties };
        if (!validateTrade(proposal, teams, season, now).legal) continue;
        const verdict = aiEvaluateTrade(parties[1], proposal, teams, season, now);
        if (!verdict.accept) continue;
        swap = { teamId: team.id, gives, userNetValue: round2(value - offerV), valueDelta: verdict.valueDelta, verdict, interestNotes: ["对方想提前兑现未来选秀权"] };
        break;
      }
      if (swap) {
        offers.push(swap);
        continue;
      }
    }
    // Roster bounds for BOTH sides: their after −out +inCount, and the user's
    // after −inCount +outCount must both stay within [min, max].
    const maxOut = Math.min(
      Math.max(0, team.players.length + inCount - CBA.minRosterSize),
      Math.max(0, CBA.maxRosterSize - userTeam.players.length + inCount),
    );
    const floorOut = Math.max(
      0,
      team.players.length + inCount - CBA.maxRosterSize,
      CBA.minRosterSize - userTeam.players.length + inCount,
    );
    if (floorOut > maxOut) continue;

    // Expendable players: bench/rotation first, weaker overall first, no-trade
    // excluded. Jittered by the save seed so teams vary but runs are stable.
    const eligible = team.players
      .filter((p) => !p.contract.noTrade)
      .filter((p) => strategy.posture !== "ASSET_ACCUMULATION" || p.age > 24 || p.ratings.overall < 72 || offeredHasStar)
      .map((p) => ({
        p,
        v: playerValue(p, season),
        order:
          (ROLE_EXPENDABILITY[p.role] ?? 2) * 100 - p.ratings.overall +
          (strategy.posture === "ASSET_ACCUMULATION" && p.age >= 27 ? -22 : 0) +
          (strategy.posture === "WIN_NOW" && p.age <= 24 && p.ratings.overall >= 74 ? 18 : 0) +
          rng.float(0, 6),
      }))
      .sort((a, b) => a.order - b.order);

    const ownedPicks = team.picks
      .filter((pk) => pk.status === "OWNED" && pk.year > season)
      .map((pk) => ({ pk, v: pickValue(pk, season) }))
      .sort((a, b) => a.v.value - b.v.value);

    let built: GeneratedOffer | null = null;

    for (let attempt = 0; attempt < 4 && !built; attempt++) {
      // Attempt 0 targets an equal-salary package; later attempts aim lower
      // (still ≥ the matching-band floor) to fit tighter value budgets.
      const targetSal = attempt === 0 ? salaryRecv : Math.max(minOut, round2(salaryRecv * (1 - attempt * 0.18)));

      // Greedy closest-fit: repeatedly take the eligible player whose salary
      // lands nearest the remaining target — converges to 1-2 clean salary
      // matches instead of stacking minimum contracts (which would blow the
      // roster-size limit on the user's side).
      const chosen: typeof eligible = [];
      let pkgVal = 0;
      let pkgSal = 0;
      const pool = [...eligible];
      while (chosen.length < maxOut) {
        if (pkgSal >= minOut && pkgSal >= targetSal - 1.0) break;
        if (!salaryMatching(salaryRecv, pkgSal, userSnap).ok && pkgSal > 0 && salaryRecv > 0) break; // user's real band
        const remaining = Math.max(0, targetSal - pkgSal);
        const feasible = pool.filter((c) => pkgVal + c.v.value <= budget + 1.5);
        if (feasible.length === 0) break;
        if (chosen.length === 0) {
          // First piece: prefer a salary-matched (±10M) player and, within that
          // window, the BEST player — star-chase psychology: the bidding team
          // sends its best tradable contract, not its worst albatross.
          feasible.sort((a, b) => {
            const da = Math.abs(salaryForSeason(a.p.contract, 0) - remaining);
            const db = Math.abs(salaryForSeason(b.p.contract, 0) - remaining);
            const wa = da <= 10 ? 0 : 1;
            const wb = db <= 10 ? 0 : 1;
            if (wa !== wb) return wa - wb;
            return wa === 0 ? b.v.value - a.v.value : da - db;
          });
        } else {
          feasible.sort(
            (a, b) =>
              Math.abs(salaryForSeason(a.p.contract, 0) - remaining) - Math.abs(salaryForSeason(b.p.contract, 0) - remaining),
          );
        }
        const pick = feasible[0];
        chosen.push(pick);
        pkgVal = round2(pkgVal + pick.v.value);
        pkgSal = round2(pkgSal + salaryForSeason(pick.p.contract, 0));
        pool.splice(pool.indexOf(pick), 1);
      }
      if (chosen.length === 0 && salaryRecv <= 0) {
        // User is sending only picks: teams answer with a single cheap asset.
        const inBudget = eligible.filter((c) => c.v.value <= budget && c.v.value > 0);
        if (inBudget.length > 0 && maxOut > 0) {
          const best = inBudget.reduce((a, b) =>
            Math.abs(b.v.value - budget * 0.6) < Math.abs(a.v.value - budget * 0.6) ? b : a,
          );
          chosen.push(best);
          pkgVal = round2(pkgVal + best.v.value);
          pkgSal = round2(pkgSal + salaryForSeason(best.p.contract, 0));
        }
      }
      if (chosen.length === 0 || chosen.length > maxOut || pkgSal < minOut) continue;
      if (salaryRecv > 0 && !salaryMatching(salaryRecv, pkgSal, userSnap).ok) continue; // user's real band

      // Picks do not use roster slots; add up to two within the value budget.
      const addedPicks: { pk: TradePick; v: Valuation }[] = [];
      if (ownedPicks.length > 0 && (strategy.posture !== "ASSET_ACCUMULATION" || offeredHasStar || rng.chance(0.15))) {
        for (const o of ownedPicks) {
          if (addedPicks.length >= 2) break;
          if (pkgVal + o.v.value > budget) continue;
          pkgVal = round2(pkgVal + o.v.value);
          addedPicks.push(o);
        }
      }

      const gives: OfferAssetRef[] = [
        ...chosen.map((c) => ({ kind: "PLAYER" as const, id: c.p.id })),
        ...addedPicks.map((o) => ({ kind: "PICK" as const, id: o.pk.id })),
      ];
      const parties: TradeParty[] = [
        { teamId: userTeamId, gives: userGives, receives: gives },
        { teamId: team.id, gives, receives: userGives },
      ];
      const validation = validateTrade({ saveId: "offers", parties }, teams, season, now);
      if (!validation.legal) continue;
      const verdict = aiEvaluateTrade(parties[1], { saveId: "offers", parties }, teams, season, now);
      if (!verdict.accept) continue;

      const userInV = round2(pkgVal);
      const userNetValue = round2(userInV - offerV);
      const notes: string[] = [];
      for (const c of chosen) {
        if (offeredPositions.has(c.p.position)) notes.push(`${c.p.name} 补强你送出的 ${c.p.position} 位置空缺`);
      }
      if (addedPicks.length > 0) notes.push(`${addedPicks.map((o) => o.v.name).join("、")} 作为补偿附上`);
      if (premiumPlayer) {
        const pm = needPremium(team, premiumPlayer);
        notes.push(
          pm >= 0.5
            ? `球星溢价：${team.aiPhase === "CONTENDER" ? "争冠窗口" : "急需球星"}，愿意为 ${premiumPlayer.name} 多付约 ${Math.round(pm * 100)}%`
            : `位置需求溢价：愿意为 ${premiumPlayer.name} 多付约 ${Math.round(pm * 100)}%`,
        );
      }
      if (strategy.posture === "WIN_NOW" && offeredHasStar) notes.push("争冠窗口：为即战力愿意付出未来首轮");
      if (strategy.posture === "ASSET_ACCUMULATION") notes.push("重建期：优先把老将换成年轻人和未来资产");
      if (strategy.posture === "LOW_COST") notes.push("附加赛策略：只为明确短板做低成本补强");
      if (snap.overSecondApron || snap.overTax) notes.push(`薪资 ${snap.totalSalary.toFixed(1)}M 超线，需要配平`);

      built = { teamId: team.id, gives, userNetValue, valueDelta: verdict.valueDelta, verdict, interestNotes: notes.slice(0, 3) };
    }
    if (built) offers.push(built);
  }

  return offers.sort((a, b) => b.userNetValue - a.userNetValue).slice(0, maxOffers);
}
