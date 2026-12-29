import type { GameService } from "../core";
import { LINEUP_POSITIONS } from "../domain/positions";
import { schemes, type Scheme } from "../domain/coaching";
import { tacticsText } from "../domain/gm";
import { rounds } from "../domain/gmSeason";
import { CBA, seasonMoney } from "../domain/salary";
import type { BroadcastCard } from "./cards";
import type { DynastyCard, PlayerCard, FreeAgencyCard, RotationCard, HonorCard } from "./cards/types";
import { planName, signingOffer } from "./assistant";
import type { TelegramPlayer, TelegramSnapshot } from "./game";
import { money, resolvePlayer, shortId } from "./players";
import type { AdvanceScope, ReadQuery, TelegramIntent, Tactics } from "./intent";

export type Button = [string, TelegramIntent];
export interface Screen {
  text: string;
  caption?: string;
  rows: Button[][];
  card?: BroadcastCard;
  highlight?: BroadcastCard;
}

const phases: Record<string, string> = {
  REGULAR_SEASON: "常规赛", PLAYOFFS: "季后赛", DRAFT: "选秀夜", FREE_AGENCY: "自由市场", OFFSEASON: "休赛期",
};

export const read = (label: string, query: ReadQuery, page = 0): Button => [label, { kind: "read", query, page }];
const advance = (label: string, scope: AdvanceScope): Button => [label, { kind: "advance", scope }];
export const detail = (text: string, rows: Button[][], card?: BroadcastCard, caption?: string): Screen =>
  ({ text, rows: [...rows, [read("返回总控", "status")]], card, caption });

function teamCard(s: TelegramSnapshot): BroadcastCard {
  const { salaryCap, firstApron, secondApron } = seasonMoney(s.season);
  return {
    kind: "team", team: s.team.abbr, name: s.team.name, date: s.date, phase: phases[s.phase],
    wins: s.team.wins, losses: s.team.losses, conference: s.team.conference, rank: s.team.wins + s.team.losses ? s.team.rank : 0,
    trust: s.gm.trust, chemistry: s.gm.chemistry, goal: s.gm.goalText, salary: s.cap.totalSalary,
    cap: salaryCap, firstApron, secondApron, form: s.form,
    starters: s.starters.map((p, i) => ({ name: p.name, position: LINEUP_POSITIONS[i], overall: p.overall })),
  };
}

function matchup(s: TelegramSnapshot) {
  const series = s.series.find((pair) => !pair.done && [pair.aTeamId, pair.bTeamId].includes(s.team.abbr));
  if (!series) {
    const last = s.series.findLast((pair) => [pair.aTeamId, pair.bTeamId].includes(s.team.abbr));
    if (last?.winnerId === s.team.abbr) return `${rounds[last.round]}晋级，等待下一轮对手。`;
    return "本队已结束本季征程，可继续观看联盟淘汰赛。";
  }
  return `${rounds[series.round]} · ${series.aTeamId} ${series.winsA}–${series.winsB} ${series.bTeamId} · G${series.gamesPlayed + 1}`;
}

function draftActions(s: TelegramSnapshot) {
  const rows: Button[][] = [];
  const draft = s.draft!;
  if (draft.nextPick && draft.nextPick === draft.myNextPick) {
    rows.push([read(`第 ${draft.nextPick} 顺位 · 挑人`, "prospects")]);
    if (draft.currentPickId) rows.push([["交易当前签位", { kind: "find", pick: draft.currentPickId }]]);
  } else {
    rows.push([[draft.myNextPick ? `推进到第 ${draft.myNextPick} 顺位` : "完成其余选秀", { kind: "draft", action: "advance" }]]);
  }
  for (const offer of s.packages) {
    const direction = offer.direction === "up" ? "向上" : "向下";
    rows.push([[`${direction} · ${offer.partner} 出 ${offer.receive}`, { kind: "package", id: offer.id }]]);
  }
  return rows;
}

export function packagePage(s: TelegramSnapshot, id: string) {
  const offer = s.packages.find(pkg => pkg.id === id);
  if (!offer) throw new Error("签位报价已失效，请返回总控。");
  return detail([`选秀夜 · ${offer.partner} 来电`, "我方送出 " + offer.give, "我方得到 " + offer.receive,
    "报价仅在当前顺位有效。"].join("\n"), [[["确认换签", { kind: "package", id, confirm: true }]]]);
}

export function home(s: TelegramSnapshot, result?: string, showTeam = false): Screen {
  const { team, gm, draft } = s;
  const deadline = `${s.season}-02-06`;
  const rank = team.wins + team.losses ? `${team.conference === "EAST" ? "东" : "西"}部第 ${team.rank}` : "待排名";
  const summary = [
    `${team.abbr} ${team.name} · ${s.date} · ${phases[s.phase]}`,
    `${team.wins} 胜 ${team.losses} 负 · ${rank} · 薪资 ${money(s.cap.totalSalary)}`,
    `老板目标 · ${gm.goalText}`,
    `信任 ${gm.trust}  /  化学反应 ${gm.chemistry}  /  建队 · ${planName[s.plan]}`,
  ].join("\n");
  const lines: string[] = [];
  if (s.godMode || s.injuriesDisabled || result?.includes("上帝模式")) {
    lines.push(`上帝模式：${s.godMode ? "开启" : "关闭"}｜伤病生成：${s.injuriesDisabled ? "关闭" : "开启"}`);
  }
  if (result) lines.push("", result);
  const rows: Button[][] = [];
  let card = teamCard(s);
  const decisionDetails: string[] = [];
  if (gm.pending) {
    const { id, title, body, choices } = gm.pending;
    lines.push("", `待决 · ${title}`);
    decisionDetails.push(body);
    for (const choice of choices) {
      decisionDetails.push(`${choice.label} · ${choice.effect}`);
      rows.push([[choice.label, { kind: "choose", decision: id, choice: choice.id }]]);
    }
    if (!showTeam) {
      card = { kind: "decision", team: team.abbr, date: s.date, trust: gm.trust, chemistry: gm.chemistry, title, body, choices };
      rows.push([read("球队战报", "status", 1)]);
    }
  } else if (s.phase === "REGULAR_SEASON") {
    if (s.date === deadline) {
      lines.push("", "交易截止日 · 今天是最后的出价机会。推进后常规交易窗口关闭。");
      rows.push([read("截止日谈判桌", "market"), read("可交易签位", "picks")]);
      rows.push([advance("结束截止日", "MONTH"), advance("打完常规赛", "REGULAR_SEASON")]);
    } else {
      rows.push([advance("下一场", "NEXT_GAME"), advance("推进一周", "WEEK"), advance("推进一月", "MONTH")]);
      if (s.date < deadline) rows.push([read("交易谈判", "market"), advance("到截止日", "DEADLINE")]);
      else rows.push([advance("打完常规赛", "REGULAR_SEASON"), read("球探报告", "prospects")]);
    }
  } else if (s.phase === "PLAYOFFS") {
    lines.push("", matchup(s));
    rows.push([read("战术与轮换", "tactics"), read("对阵树", "bracket")]);
    rows.push([advance("下一场", "NEXT_GAME"), advance("打一轮", "PLAYOFF_ROUND"), advance("打完季后赛", "PLAYOFFS")]);
  } else if (draft) {
    if (draft.nextPick === 1) {
      lines.push("", "乐透倒序揭晓，前四签最后公布。");
      rows.push([read("揭晓乐透抽签", "lottery"), read("跳过揭晓", "lottery", 3)]);
      rows.push([read("球探报告", "prospects"), read("季后赛回顾", "bracket")]);
    } else {
      lines.push("", draft.myNextPick === draft.nextPick ? `轮到你了 · 总第 ${draft.nextPick} 顺位`
        : `下一签 #${draft.nextPick} · ${draft.myNextPick ? "我方 #" + draft.myNextPick : "本队已无待选签位"}`);
      rows.push(...draftActions(s));
      rows.push([read("我的签位", "picks"), read("交易谈判", "market")]);
    }
  } else if (s.phase === "FREE_AGENCY") {
    lines.push("", `开幕名单 ${s.roster.length}/${CBA.maxRosterSize} · 帽空间 ${money(s.cap.capSpace)}`);
    rows.push([read("自由球员", "free_agents"), read("合同与选项", "contracts")]);
    rows.push([advance("观察市场一天", "DAY"), ["开始新赛季", { kind: "engine_action", action: "start_new_season", params: {} }]]);
    rows.push([read("交易谈判", "market"), read("选秀权", "picks")]);
  }
  if (s.offers.length) {
    const call = s.offers[0];
    lines.push(`${call.fromTeam} 来电 · 愿出 ${call.giveNames.join("、")}${call.expiresOn ? "，有效至 " + call.expiresOn : ""}`);
    rows.push([[`查看来电 · ${s.offers.length} 份`, { kind: "incoming", id: call.id }], read("全部报价", "market")]);
  }
  if (s.sheets.length || s.roster.some((p) => p.option)) {
    lines.push(`合同待办 · ${s.sheets.length} 份报价单，${s.roster.filter((p) => p.option).length} 份球队选项`);
    if (s.phase !== "FREE_AGENCY") rows.push([read("处理合同待办", "contracts")]);
  }
  const nominees = s.legends.filter(p => p.decision === "pending");
  if (nominees.length) {
    lines.push(`球衣退役提名 · ${nominees[0].name} · ${nominees[0].reason}`);
    rows.push([read("决定球衣退役 · " + nominees.length, "honor")]);
  }
  if (s.market.bids.length) {
    lines.push("竞价进行中 · " + s.market.bids.length + " 人");
    rows.push(...bidLinks(s, 0, 3));
  }
  if (s.phase !== "PLAYOFFS") rows.push([read("轮换与体系", "tactics"), read("选秀球探", "prospects")]);
  const headlines = gm.news.filter((item) => !result?.includes(item) && !item.startsWith("今天是交易截止日"));
  const breaking = headlines.find((item) => item.startsWith("交易完成"));
  if (s.date === deadline && breaking) headlines.unshift(...headlines.splice(headlines.indexOf(breaking), 1));
  if (headlines.length) lines.push("", "联盟快讯", ...headlines.slice(0, gm.pending ? 2 : 3));
  if (s.form.length && s.phase === "REGULAR_SEASON") rows.push([["上场战报", { kind: "recap" }]]);
  rows.push([read("阵容", "roster"), read("副总建议", "report"), read("联盟新闻", "events")]);
  rows.push([read("薪资与资产", "cap"), read("王朝", "history"), read(s.godMode ? "上帝模式 · 开" : "上帝模式", "god")]);
  const caption = [!team.wins && !team.losses ? gm.goalText : "", ...lines,
    ...(card.kind === "team" ? decisionDetails : [])].join("\n").trim();
  return { text: [summary, ...lines, ...decisionDetails].join("\n"), rows, card, caption: caption || `建队方向 · ${planName[s.plan]}` };
}

export function pager(query: ReadQuery, page: number, count: number, size: number) {
  const buttons: Button[] = [];
  if (page > 0) buttons.push(read("上一页", query, page - 1));
  if ((page + 1) * size < count) buttons.push(read("下一页", query, page + 1));
  return buttons.length ? [buttons] : [];
}

export function dynastyCard(s: TelegramSnapshot, page = 0): DynastyCard | undefined {
  const h = s.gm.history[page];
  if (!h) return;
  const years = (team: string | null) => s.gm.history
    .filter((entry) => team && entry.championTeam === team && entry.season <= h.season)
    .map((entry) => entry.season).sort((a, b) => a - b);
  return {
    kind: "dynasty", season: h.season, champion: h.champion, championTeam: h.championTeam,
    mvp: h.mvp, dpoy: h.dpoy, fmvp: h.fmvp, roy: h.roy, allNba: h.allNba,
    team: s.team.abbr, titles: years(s.team.abbr), championTitles: years(h.championTeam),
  };
}

function prospectList(s: TelegramSnapshot, page: number) {
  const rows: Button[][] = [];
  const lines = [`${s.draftYear} 届 · 还可试训 ${s.workouts}/5 人`, "按潜力区间排序。试训可解锁评分、模板和风险。"];
  if (s.draft && s.draft.nextPick !== 1) rows.push(...draftActions(s).filter(row => row[0][1].kind !== "read"));
  for (const p of s.prospects.slice(page * 6, page * 6 + 6)) {
    const level = p.scouted ? p.ratings.overall + " OVR" : p.style;
    lines.push(`${p.position}  ${p.name} · ${level}\n${p.age} 岁 · 潜力 ${p.floor}–${p.ceiling}`);
    rows.push([[(p.scouted ? "已试训" : p.position) + "  " + p.name, { kind: "player", player: p.id, source: "prospects", page }]]);
  }
  rows.push(...pager("prospects", page, s.prospects.length, 6));
  return detail(lines.join("\n\n"), rows);
}

function playerList(s: TelegramSnapshot, source: "roster" | "free_agents", page: number) {
  const size = 6;
  const pool = source === "free_agents" ? s.freeAgents : s[source];
  const labels = { roster: "阵容", free_agents: "自由市场" };
  const rows: Button[][] = [];
  const lines = [`${s.team.abbr} · ${labels[source]}  ${pool.length} 人`];
  if (source === "free_agents") rows.push(...bidLinks(s, page * size, size));
  if (source === "free_agents") lines.push(s.phase === "REGULAR_SEASON" ? "常规赛只能签剩余赛季底薪。" : "点姓名预演报价，鸟权球员可超帽续签。");
  for (const p of pool.slice(page * size, (page + 1) * size)) {
    const terms = source === "free_agents" ? `${p.bird ? "鸟权 · " : ""}要价 ${money(p.salary)}` : `${money(p.salary)} · ${p.yearsLeft} 年${p.injured ? " · 伤停" : ""}`;
    lines.push(`${p.position}  ${p.name} · ${p.overall} OVR\n${p.age} 岁 · ${terms}`);
    rows.push([[`${p.overall}  ${p.name}`, { kind: "player", player: p.id, source, page }]]);
  }
  rows.push(...pager(source, page, pool.length, size));
  if (source === "roster") rows.push([read("战术轮换", "tactics"), read("合同", "contracts"), read("选秀权", "picks")]);
  const card = source === "free_agents" ? marketCard(s, page) : undefined;
  return detail(lines.join("\n\n"), rows, card);
}

function production(s: TelegramSnapshot, p: TelegramPlayer): PlayerCard["production"] {
  const stats = p.stats;
  if (!stats) return { label: s.form.length ? "本季尚未出场" : "待开赛" };
  const label = stats.season < s.season ? "上赛季" : s.phase === "PLAYOFFS" ? "本季含季后赛" : "本赛季";
  const average = (total: number) => (total / stats.g).toFixed(1);
  const percent = (made: number, attempts: number) => attempts ? (100 * made / attempts).toFixed(1) + "%" : "—";
  return {
    label: `${label} · ${stats.g} 场`,
    values: [average(stats.pts), average(stats.reb), average(stats.ast), percent(stats.fgm, stats.fga), percent(stats.tpm, stats.tpa)],
  };
}

export function playerPage(s: TelegramSnapshot, intent: Extract<TelegramIntent, { kind: "player" }>) {
  const p = resolvePlayer([...s.league, ...s.freeAgents, ...s.prospects], intent.player);
  const rows: Button[][] = [];
  if ("scouted" in p) {
    if (s.draft?.nextPick && s.draft.nextPick === s.draft.myNextPick) {
      rows.push([[`第 ${s.draft.nextPick} 顺位选中他`, { kind: "draft", action: "pick", player: p.id }]]);
    }
    if (!p.scouted) {
      if (s.workouts) rows.unshift([["试训 · 消耗 1 点", { kind: "scout", player: p.id, page: intent.page }]]);
      rows.push([read("返回名单", "prospects", intent.page)]);
      return detail(`${p.name} · ${p.position} · ${p.age} 岁\n${p.style} · 潜力 ${p.floor}–${p.ceiling}\n本届剩余 ${s.workouts}/5 次试训`, rows);
    }
  }
  const scouting = "scouted" in p ? p.scouting : undefined;
  const r = p.ratings;
  const pro = "scouted" in p ? undefined : p;
  const traits: [string, number][] = [
    ["外线投射", r.threePoint], ["串联进攻", r.playmaking], ["护筐", r.interiorD],
    ["单防", r.perimeterD], ["冲抢篮板", r.rebounding], ["篮下终结", r.finishing],
  ];
  const tags = traits.sort((a, b) => b[1] - a[1]).slice(0, 2).map(([tag]) => tag);
  const personality = r.usageTendency >= 0.28 ? "主攻型" : r.playmaking >= 78 ? "组织型" : r.usageTendency <= 0.16 ? "无球型" : "团队型";
  const free = pro?.status === "FREE_AGENT";
  const contract = "scouted" in p ? `待选新秀 · 模板 ${p.scouting.comparison}` : free ? `要价 ${money(p.salary)}` : `${money(p.salary)} / ${p.yearsLeft} 年`;
  const status = !pro ? "已试训" : free ? "自由球员" : pro.injured ? "伤停" : pro.morale < 40 ? "不满" : pro.morale >= 75 ? "积极" : "稳定";
  const stage = p.age < 26 ? "成长期" : p.age <= 31 && r.overall >= 80 ? "巅峰期" : "维持期";
  const stats = pro && production(s, pro);
  const lines = [
    `${p.name} · ${p.position} · ${p.age} 岁`,
    `${r.overall} OVR / ${r.potential == null ? stage : r.potential + " POT"} · ${contract}`,
    `${personality} · ${tags.join("、")} · ${pro?.injury ?? status}`,
    `三分 ${r.threePoint} · 组织 ${r.playmaking} · 篮板 ${r.rebounding} · 外防 ${r.perimeterD} · 内防 ${r.interiorD}`,
  ];
  if (stats?.values) {
    const [pts, reb, ast, fg, three] = stats.values;
    lines.push(`${stats.label} · 场均 ${pts} 分 / ${reb} 篮板 / ${ast} 助攻 · 投篮 ${fg} / 三分 ${three}`);
  } else if (stats) lines.push(stats.label);
  if (scouting) {
    lines.push("", `模板 · ${scouting.comparison}`, `上限区间 ${scouting.floor}–${scouting.ceiling} · 置信度 ${Math.round(scouting.confidence * 100)}%`,
      `优势 · ${scouting.strengths.join("、")}`, `风险 · ${scouting.weaknesses.join("、") || "样本有限，成长幅度仍有变数"}`);
    lines.push("本届剩余 " + s.workouts + "/5 次试训");
  } else if (pro && free && ["FREE_AGENCY", "REGULAR_SEASON"].includes(s.phase)) {
    rows.push([["预演签约", signingOffer(s, pro)]]);
  } else if (pro?.teamId === s.team.abbr) {
    const p = pro;
    rows.push([["调整负荷", { kind: "load", player: p.id }]]);
    if (s.phase !== "PLAYOFFS" && (s.phase !== "REGULAR_SEASON" || s.date <= `${s.season}-02-06`)) rows.push([["向联盟询价", { kind: "find", player: p.id }]]);
    if (p.extension) rows.push([["预演续约", { kind: "extension", player: p.id }]]);
    if (!p.injured && !s.starters.includes(p)) rows.push([["提上首发", { kind: "starter", player: p.id }]]);
    if (s.roster.length > CBA.minRosterSize) rows.push([["查看裁员成本", { kind: "release", player: p.id }]]);
  }
  if (s.godMode && !scouting) lines.push(`上帝模式 · 可输入「把 ${p.name} 的三分调到 95」。`);
  if (intent.source) rows.push([read("返回名单", intent.source, intent.page)]);
  return detail(lines.join("\n"), rows, { kind: "player", team: pro?.teamId ?? (scouting ? "DRAFT" : "FA"), name: p.name,
    position: p.position, age: p.age, contract, status, ratings: r, morale: pro?.morale ?? null, personality, tags,
    stage: r.potential == null ? stage : undefined, production: stats });
}

type Bid = TelegramSnapshot["market"]["bids"][number];

function bidLinks(s: TelegramSnapshot, offset: number, count: number): Button[][] {
  return s.market.bids.slice(offset, offset + count).flatMap((bid): Button[][] => {
    const player = s.freeAgents.find(p => p.id === bid.playerId);
    if (!player) return [];
    return [[[`第 ${bid.round} 轮 · ${player.name}`, { kind: "bid", action: "view", id: bid.id }]]];
  });
}

function marketCard(s: TelegramSnapshot, page = 0, focus?: Bid): FreeAgencyCard {
  const { salaryCap, luxuryTax, firstApron, secondApron } = seasonMoney(s.season);
  const { bids, mle, bae } = s.market;
  const byId = new Map(bids.map(bid => [bid.playerId, bid]));
  const featured = focus ? [focus, ...bids.filter(bid => bid !== focus)] : bids;
  const pool = new Set([...featured.map(b => s.freeAgents.find(p => p.id === b.playerId)), ...s.freeAgents.slice(page * 6, page * 6 + 6)]);
  const targets = [...pool].filter(p => !!p).slice(0, 5).map(p => {
    const bid = byId.get(p.id);
    const status = bid ? `第 ${bid.round} 轮 · ${bid.leading ? "领先" : "待加码"}` + (bid.rival ? ` · ${bid.rival} ${money(bid.rivalSalary)}` : "")
      : p.bird ? "鸟权续约 · 要价" : "市场要价";
    return { name: p.name, position: p.position, overall: p.overall, price: bid?.salary ?? p.salary, status, leading: bid?.leading };
  });
  const available = (amount: number) => amount > 0 ? money(amount) : "不可用";
  const exceptions = s.phase === "FREE_AGENCY"
    ? [`中产 MLE   ${available(mle)}`, `双年 BAE   ${available(bae)}`, `鸟权   ${s.freeAgents.filter(p => p.bird).length} 人`]
    : [`预计奢侈税   ${money(s.cap.taxBill)}`, `阵容   ${s.roster.length} 人`];
  return { kind: "free_agency", team: s.team.abbr, date: s.date, salary: s.cap.totalSalary,
    cap: salaryCap, tax: luxuryTax, firstApron, secondApron, targets, exceptions };
}

export function bidPage(s: TelegramSnapshot, bid: Bid, message?: string) {
  const player = resolvePlayer(s.freeAgents, bid.playerId);
  const terms = [bid.playerOption && "球员选项", bid.teamOption && "球队选项", bid.core && "首发核心"].filter(Boolean);
  const lines = [message, `${player.name} · 第 ${bid.round}/3 轮 · ${bid.leading ? "我方领先" : "等待加码"}`,
    `我方 ${bid.years} 年 × ${money(bid.salary)}`, ...terms,
    bid.rival ? `${bid.rival} 出价 ${money(bid.rivalSalary)}/年` : "暂无竞争报价",
    `每次选择推进一轮，第三轮决定归属。报价于 ${bid.expiresOn} 到期。`];
  const action = (label: string, choice: Extract<TelegramIntent, { kind: "bid" }>["action"]): Button =>
    [label, { kind: "bid", action: choice, id: bid.id, round: bid.round }];
  const concessions: Button[] = [];
  if (bid.years >= 2 && !bid.playerOption) concessions.push(action("给球员选项", "option"));
  if (!bid.core) concessions.push(action("承诺战术核心", "core"));
  const rows = [[action("加价", "raise"), action("维持报价", "hold")]];
  if (concessions.length) rows.push(concessions);
  rows.push([action("退出竞价", "withdraw"), read("自由球员", "free_agents")]);
  return detail(lines.filter(Boolean).join("\n"), rows, marketCard(s, 0, bid));
}

export function signPage(s: TelegramSnapshot, player: TelegramPlayer, preview: ReturnType<GameService["previewFaOffer"]>) {
  const { years, avgSalary, option } = preview.terms;
  const lines = [
    `${player.name} · ${preview.accepted ? "初步意向积极" : "暂未谈妥"}`,
    `${years} 年 · 年薪 ${money(avgSalary)}${option ? " · 末年球队选项" : ""}`,
    `意愿 ${preview.interest}/100 · 签约后总薪资 ${money(s.cap.totalSalary + avgSalary)}`,
  ];
  if (preview.reason) lines.push(preview.reason);
  if (preview.restricted) lines.push("受限自由球员，母队仍可匹配报价。");
  if (player.bird) lines.push("拥有鸟权，可超帽留人。");
  const rows: Button[][] = [];
  if (s.phase === "FREE_AGENCY") lines.push("三轮竞价 · 可追加年薪、球员选项或首发承诺。");
  if (preview.mechanism) {
    const method = { SPACE: "薪资空间", MINIMUM: "底薪特例", MLE: "中产特例", BAE: "双年特例", BIRD: "鸟权续约", NONE: "额度不足" };
    lines.push("预计使用 · " + method[preview.mechanism]);
  }
  if (preview.accepted || preview.mechanism) rows.push([[s.phase === "FREE_AGENCY" ? "参与竞价" : "确认签约", { kind: "sign", mode: "execute", player: player.id, years, avgSalary, option }]]);
  const alt = preview.alternative;
  if (alt && (alt.years < years || alt.avgSalary < avgSalary)) {
    rows.push([[`压价预演 · ${alt.years} 年 ${money(alt.avgSalary)}`, { kind: "sign", mode: "preview", player: player.id, ...alt }]]);
  }
  if (!preview.accepted && s.phase === "FREE_AGENCY") {
    const min = seasonMoney(s.season).minimumSalary;
    if (avgSalary !== min) rows.push([["试一年底薪", { kind: "sign", mode: "preview", player: player.id, years: 1, avgSalary: min }]]);
    if (preview.mechanism) rows.push([["加价 10% 预演", { kind: "sign", mode: "preview", player: player.id, years: Math.max(3, years), avgSalary: Math.ceil(avgSalary * 110) / 100 }]]);
    if (!player.bird && !preview.mechanism) {
      for (const [label, salary, term] of [["中产", s.market.mle, 3], ["双年", s.market.bae, 2]] as const) {
        if (salary > min && salary < avgSalary) rows.push([[`${label}预演 · ${term} 年 ${money(salary)}`, { kind: "sign", mode: "preview", player: player.id, years: term, avgSalary: salary }]]);
      }
    }
  }
  rows.push([read("自由球员", "free_agents")]);
  return detail(lines.join("\n"), rows, s.phase === "FREE_AGENCY" ? marketCard(s) : undefined);
}

const loadNames = { push: "冲刺", normal: "常规", manage: "管理" };

export function loadPage(s: TelegramSnapshot, player: TelegramPlayer) {
  const current = s.coaching.loads[player.id] ?? "normal";
  const lines = [`${player.name} · 体能 ${player.stamina}% · ${loadNames[current]}`,
    "全力冲刺会增加体能消耗和伤病风险。负荷管理会缩短常规赛出场时间，背靠背轮休，为季后赛储备体能。",
    s.minutes[player.id] ? "已指定的目标分钟优先执行。" : ""];
  const options = [["push", "全力冲刺"], ["normal", "常规轮换"], ["manage", "负荷管理 · 背靠背轮休"]] as const;
  const rows = options.map(([mode, name]): Button[] => [[(mode === current ? "✓ " : "") + name, { kind: "load", player: player.id, mode }]]);
  rows.push([read("返回轮换", "tactics")]);
  return detail(lines.join("\n"), rows);
}

function rotationCard(s: TelegramSnapshot): RotationCard {
  const { scheme, loads, bonus, minutes } = s.coaching;
  const salary = (players: TelegramPlayer[]) => players.reduce((total, p) => total + p.salary, 0);
  const starters = salary(s.starters);
  const rotation = [...s.starters, ...s.roster.filter(p => !s.starters.includes(p) && minutes[p.id] > 0)
    .sort((a, b) => minutes[b.id] - minutes[a.id])].slice(0, 10);
  const payroll = [{ name: "首发", amount: starters }, { name: "替补", amount: salary(s.roster) - starters },
    { name: "死钱", amount: s.cap.totalSalary - salary(s.roster) }].filter(p => p.amount > 0.005);
  return {
    kind: "rotation_chemistry", team: s.team.abbr, date: s.date, chemistry: s.gm.chemistry, bonus, payroll,
    scheme: scheme ? schemes[scheme].label : "自定义",
    rotation: rotation.map((player, i) => ({
      name: player.name, position: s.starters.includes(player) ? LINEUP_POSITIONS[i] : player.position,
      mode: player.injured ? "伤停" : loadNames[loads[player.id] ?? "normal"],
      stamina: player.stamina, minutes: Math.round(minutes[player.id] ?? 0),
    })),
  };
}

function tacticsPage(s: TelegramSnapshot) {
  const { tactics } = s.gm;
  const series = s.series.find((pair) => !pair.done && [pair.aTeamId, pair.bTeamId].includes(s.team.abbr));
  const opponent = series?.aTeamId === s.team.abbr ? series.bTeamId : series?.aTeamId;
  const card = rotationCard(s);
  const lines = [s.phase === "PLAYOFFS" ? matchup(s) : "轮换与体系", card.scheme + " · " + tacticsText(tactics),
    `化学反应 ${card.chemistry} · 体系修正 ${card.bonus > 0 ? "+" : ""}${card.bonus}`];
  const starters = s.starters.map((p, i) => `${LINEUP_POSITIONS[i]}  ${p.name}${s.minutes[p.id] ? " · " + s.minutes[p.id] + " 分钟" : ""}`);
  if (opponent) {
    const core = s.league.filter((p) => p.teamId === opponent && !p.injured).sort((a, b) => b.overall - a.overall).slice(0, 5);
    if (core.length) {
      const star = core[0];
      const shooting = core.reduce((n, p) => n + p.ratings.threePoint, 0) / core.length;
      const rim = core.reduce((n, p) => n + p.ratings.inside, 0) / core.length;
      lines.push(`${opponent} 核心 · ${star.name} ${star.overall} OVR`,
        `主力五人三分 ${shooting.toFixed(0)} / 内线 ${rim.toFixed(0)}，建议${shooting > rim ? "优先扑外线" : "收缩保护篮下"}。`);
    }
  }
  lines.push("", ...starters, "", "每行依次调整节奏、防守和轮换。缩短轮换会增加主力体能消耗。");
  const group = (key: keyof Tactics, values: [string, Tactics[keyof Tactics]][]): Button[] =>
    values.map(([label, value]) => [`${tactics[key] === value ? "✓ " : ""}${label}`, { kind: "tactics", tactics: { ...tactics, [key]: value } }]);
  const preset = (scheme: Scheme): Button => [(s.coaching.scheme === scheme ? "✓ " : "") + schemes[scheme].label, { kind: "scheme", scheme }];
  const rows: Button[][] = [
    [preset("space"), preset("grit")], [preset("seven"), preset("twin")],
    group("pace", [["降速", "slow"], ["均衡", "balanced"], ["提速", "fast"]]),
    group("defense", [["护筐", "paint"], ["均防", "balanced"], ["扑外线", "perimeter"]]),
    group("rotation", [["短轮换", "tight"], ["常规轮换", "balanced"], ["深轮换", "deep"]]),
    [read("更换首发", "roster")],
  ];
  for (const p of s.roster.slice(0, 5)) {
    const mode = loadNames[s.coaching.loads[p.id] ?? "normal"];
    rows.push([[`${p.name} · ${mode} · ${p.stamina}%`, { kind: "load", player: p.id }]]);
  }
  if (s.phase === "PLAYOFFS") rows.push([advance("下一场", "NEXT_GAME"), advance("打一轮", "PLAYOFF_ROUND")]);
  return detail(lines.join("\n"), rows, card);
}

function contracts(s: TelegramSnapshot) {
  const rows: Button[][] = [];
  const lines = [`${s.team.abbr} · 合同谈判`];
  for (const sheet of s.sheets) {
    const p = s.freeAgents.find((p) => p.id === shortId(sheet.playerId));
    lines.push(`${shortId(sheet.fromTeamId)} 给 ${p?.name} 开出 ${sheet.years} 年 ${money(sheet.salary)}/年，${sheet.expiresOn} 截止。`);
    rows.push([true, false].map((match): Button => [`${match ? "匹配" : "放弃"} · ${p?.name}`, { kind: "engine_action", action: "match_offer", params: { sheetId: sheet.id, match } }]));
  }
  for (const p of s.roster.filter((p) => p.option)) {
    lines.push(`球队选项 · ${p.name} ${money(p.salary)}`);
    rows.push([["执行 · " + p.name, { kind: "engine_action", action: "exercise_option", params: { playerId: p.id } }],
      ["放弃 · " + p.name, { kind: "engine_action", action: "decline_option", params: { playerId: p.id } }]]);
  }
  for (const p of s.roster.filter((p) => p.extension && !p.option)) {
    rows.push([[`预演续约 · ${p.name} · 剩 ${p.yearsLeft} 年`, { kind: "extension", player: p.id }]]);
  }
  for (const p of s.freeAgents.filter((p) => p.bird && !s.sheets.some((sheet) => shortId(sheet.playerId) === p.id))) {
    rows.push([[`鸟权续签 · ${p.name}`, signingOffer(s, p)]]);
  }
  if (!rows.length) lines.push("目前没有需要处理的合同。");
  rows.push([read("薪资与资产", "cap")]);
  return detail(lines.join("\n"), rows);
}

export function readPage(s: TelegramSnapshot, query: ReadQuery, page = 0): Screen {
  const { team, cap, draft, gm } = s;
  switch (query) {
    case "roster":
    case "free_agents":
      return playerList(s, query, page);
    case "prospects": return prospectList(s, page);
    case "contracts": return contracts(s);
    case "cap": {
      const limits = seasonMoney(s.season);
      const lines = [`${team.abbr} · 总薪资 ${money(cap.totalSalary)} · ${s.roster.length} 人`];
      for (const [name, value] of [["工资帽", limits.salaryCap], ["奢侈税线", limits.luxuryTax], ["第一土豪线", limits.firstApron], ["第二土豪线", limits.secondApron]] as const) {
        const gap = value - cap.totalSalary;
        lines.push(`${name} ${money(value)} · ${gap < 0 ? "超出" : "还差"} ${money(Math.abs(gap))}`);
      }
      if (cap.overSecondApron) lines.push("第二土豪线限制 · 不能打包多份薪资，交易接收额受限，只能用底薪或鸟权签人。");
      const card = marketCard(s);
      lines.push(card.exceptions.join(" · "));
      return detail(lines.join("\n"), [[read("合同与选项", "contracts"), read("选秀权", "picks")],
        [read("球探报告", "prospects"), read("自由球员", "free_agents")], [read("交易谈判", "market")]], card);
    }
    case "picks": {
      const picks = s.picks.slice(page * 7, page * 7 + 7);
      const rows: Button[][] = picks.map((p) => {
        const protectedTop = p.protection?.type === "LOTTERY_TOP_X" ? ` · 前 ${p.protection.x} 保护` : "";
        const slot = draft && draft.nextPick !== 1 && p.year === s.season - 1 ? draft.order.findIndex((slot) => slot.round === p.round && slot.originalTeamId === p.originalTeamId) : -1;
        return [[`${p.year} ${p.originalTeamId} ${p.round === 1 ? "首轮" : "次轮"}${slot >= 0 ? " #" + (slot + 1) : ""}${protectedTop}`, { kind: "find", pick: p.id }]];
      });
      rows.push(...pager(query, page, s.picks.length, 7), [read("球探报告", "prospects")]);
      return detail(`${team.abbr} · ${s.picks.length} 枚选秀权\n点击签位向联盟询价。`, rows);
    }
    case "events": {
      const news = [...new Set([...gm.news, ...s.events.map((e) => e.message)])];
      const items = news.slice(page * 5, page * 5 + 5);
      return detail([`联盟快讯 · ${s.date}`, ...items].join("\n\n"), pager(query, page, news.length, 5));
    }
    case "honor": {
      const titles = gm.history.filter(h => h.championTeam === team.abbr).map(h => h.season).reverse();
      const nominees = s.legends.filter(p => p.decision === "pending");
      const legends = s.legends.filter(p => p.decision !== "pending").reverse();
      const rows: Button[][] = [];
      const lines = [team.name + " · 队史名宿殿堂"];
      if (titles.length) lines.push("冠军旗帜 · " + titles.join("、"));
      const nominee = nominees[0];
      if (nominee) {
        lines.push(`提名 · ${nominee.name} · ${nominee.season} 年${nominee.reason}，是否退役 ${nominee.number} 号球衣？`);
        rows.push([[`退役 ${nominee.number} 号`, { kind: "honor", player: nominee.id, retire: true }],
          ["仅入选殿堂", { kind: "honor", player: nominee.id, retire: false }]]);
      }
      const shown = legends.slice(page * 9, page * 9 + 9);
      for (const p of shown) lines.push(`${p.name} · ${p.reason}` + (p.decision === "retired" ? ` · ${p.number} 号已退役` : ""));
      if (!s.legends.length) lines.push("赛季结束时，冠军核心、总决赛 MVP、功勋退役老将和效力满五季的球员会获得提名。");
      rows.push(...pager("honor", page, legends.length, 9), [read("王朝", "history")]);
      const card: HonorCard | undefined = titles.length || shown.length ? {
        kind: "ring_of_honor", team: team.abbr, name: team.name, titles,
        legends: shown.map(p => ({ ...p, retired: p.decision === "retired" })),
      } : undefined;
      return detail(lines.join("\n"), rows, card);
    }
    case "history": {
      const seasons = gm.history;
      const h = seasons[page];
      if (!h) return detail(`${team.name} · 开创王朝\n首个赛季结束后，这里会记录总冠军、个人奖项和球队里程碑。\n本季目标 · ${gm.goalText}`, [[read("名宿殿堂", "honor")]]);
      const lines = [`${h.season} 年 · 总冠军 ${h.champion}`, `总决赛 MVP  ${h.fmvp}`,
        `MVP  ${h.mvp}`, `DPOY  ${h.dpoy}`, `ROY  ${h.roy}`, "", "最佳阵容", ...h.allNba,
        "", ...h.milestones, ...h.steals.map((steal) => "选秀捡漏 · " + steal)];
      return detail(lines.join("\n"), [[read("名宿殿堂", "honor")], ...pager(query, page, seasons.length, 1)], dynastyCard(s, page));
    }
    case "tactics": return tacticsPage(s);
    case "bracket": {
      if (!s.series.length) return detail("常规赛结束后将按东西部排名生成季后赛对阵。", []);
      const matches = s.series.map((pair) => `${rounds[pair.round]} · ${pair.aTeamId} ${pair.winsA}–${pair.winsB} ${pair.bTeamId}`);
      const rows = s.phase === "PLAYOFFS" ? [[read("战术与轮换", "tactics"), advance("打一轮", "PLAYOFF_ROUND")]] : [];
      const caption = s.phase === "PLAYOFFS" ? matchup(s) : matches.at(-1);
      return detail(matches.join("\n"), rows, { kind: "bracket", team: team.abbr, season: s.phase === "PLAYOFFS" ? s.season : s.season - 1, series: s.series }, caption);
    }
    case "lottery": {
      if (!draft) return detail("季后赛结束后举行乐透抽签。", [[read("考察新秀", "prospects")]]);
      const revealed = [10, 12, 13, 14][page] ?? 14;
      const order = draft.order.slice(0, 14);
      const picks = order.slice(14 - revealed).reverse().map((slot) => `#${slot.pickNumber}  ${slot.holderTeamId}${slot.originalTeamId !== slot.holderTeamId ? " · 来自 " + slot.originalTeamId : ""}`);
      const lines = [`${s.season - 1} 乐透抽签 · ${revealed === 14 ? "状元签归 " + order[0].holderTeamId : "前 " + (14 - revealed) + " 签待揭晓"}`, ...picks];
      const rows = revealed < 14 ? [[read(["揭晓第 4、3 顺位", "揭晓榜眼", "揭晓状元"][page], query, page + 1)]] : draftActions(s);
      if (draft.nextPick !== draft.myNextPick || revealed < 14) rows.push([read("球探报告", "prospects")]);
      return detail(lines.join("\n"), rows, { kind: "lottery", team: team.abbr, year: s.season - 1, order, revealed }, lines[0]);
    }
    case "god": {
      const rows: Button[][] = [[[s.godMode ? "关闭上帝模式" : "开启上帝模式", { kind: "god", action: s.godMode ? "disable" : "enable" }]]];
      if (s.godMode) rows.push([[s.injuriesDisabled ? "恢复伤病" : "无伤病", { kind: "god", action: s.injuriesDisabled ? "injuries_off" : "injuries_on" }],
        ["清除伤病", { kind: "god", action: "heal" }]], [["撤销上帝操作", { kind: "god", action: "undo" }], read("选择球员", "roster")]);
      return detail(`上帝模式 · ${s.godMode ? "开启" : "关闭"}\n伤病生成 · ${s.injuriesDisabled ? "关闭" : "开启"}\n开启后可以输入「把 ${s.roster[0]?.name} 的三分调到 95」，也可在交易预演里强制成交。`, rows);
    }
    default: return home(s, undefined, page === 1);
  }
}
