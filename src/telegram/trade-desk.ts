import type { GameService } from "../core";
import { seasonMoney } from "../domain/salary";
import type { AiGmVerdict, TradeAsset, TradeParty } from "../domain/types";
import type { Negotiation, TelegramPlayer, TelegramSnapshot } from "./game";
import type { Deal, TelegramIntent } from "./intent";
import { findPick, money, resolvePlayer, TEAM_NAMES } from "./players";
import { detail, pager, read, type Button } from "./screens";

type Trade = Extract<TelegramIntent, { kind: "trade" }>;
type DeskAction = Extract<TelegramIntent, { kind: "trade" | "find" | "counter" | "negotiation" | "offer" | "incoming" }>;
const stance = { CONTENDER: "争冠买家", PLAYOFF: "季后赛补强", BUBBLE: "谨慎买家", REBUILD: "重建卖家" };
const approach = (v?: AiGmVerdict) => v?.teamPhase ? stance[v.teamPhase] : "对方经理";
const active = (n: Negotiation) => n.status === "OPEN" || n.status === "READY";

function label(s: TelegramSnapshot, asset: TradeAsset) {
  if (asset.kind === "PLAYER") return s.league.find((p) => p.id === asset.id)?.name ?? "球员已离队";
  const p = s.allPicks.find((pick) => pick.id === asset.id);
  if (!p) return "签位已使用";
  const protection = p.protection?.type === "LOTTERY_TOP_X" ? ` · 前 ${p.protection.x} 保护` : "";
  return `${p.year} ${p.originalTeamId} ${p.round === 1 ? "首轮" : "次轮"}${protection}`;
}

function cardAsset(s: TelegramSnapshot, asset: TradeAsset) {
  const p = asset.kind === "PLAYER" && s.league.find((p) => p.id === asset.id);
  if (!p) return label(s, asset);
  return { name: p.name, detail: `${p.position} · ${p.overall} OVR · ${p.age} 岁 · ${money(p.salary)}` };
}

function assetNames(assets: ReturnType<typeof cardAsset>[]) {
  return assets.map((asset) => typeof asset === "string" ? asset : asset.name).join("、");
}

function resolveDeal(s: TelegramSnapshot, intent: Trade): Deal {
  const give: TradeAsset[] = [];
  const receive: TradeAsset[] = [];
  for (const name of intent.givePlayers ?? []) give.push({ kind: "PLAYER", id: resolvePlayer(s.roster, name).id });
  for (const name of intent.givePicks ?? []) give.push({ kind: "PICK", id: findPick(s.picks, name).id });
  const partner = intent.partner?.toUpperCase();
  const targets = s.teams.filter((t) => t.abbr !== s.team.abbr
    && (!partner || [t.abbr, t.name, t.city, t.city + t.name, TEAM_NAMES[t.abbr]].includes(partner)));
  const valid = new Set(targets.map((t) => t.abbr));
  const owners = new Set<string>();
  for (const name of intent.receivePlayers ?? []) {
    const p = resolvePlayer(s.league.filter((p) => p.teamId && valid.has(p.teamId)), name);
    receive.push({ kind: "PLAYER", id: p.id });
    owners.add(p.teamId!);
  }
  for (const name of intent.receivePicks ?? []) {
    const p = findPick(s.allPicks.filter((p) => valid.has(p.holderTeamId)), name);
    receive.push({ kind: "PICK", id: p.id });
    owners.add(p.holderTeamId);
  }
  if (!give.length || !receive.length) throw new Error("请列出双方送出的球员或签位。");
  if (owners.size !== 1) throw new Error("对方筹码需要属于同一支球队。");
  if (new Set([...give, ...receive].map((a) => a.id)).size !== give.length + receive.length) throw new Error("请移除重复的筹码。");
  return { partner: [...owners][0], give, receive };
}

function proposal(deal: Deal, mode: Trade["mode"] = "preview"): Trade {
  const ids = (assets: TradeAsset[], kind: TradeAsset["kind"]) => assets.filter((a) => a.kind === kind).map((a) => a.id);
  return { kind: "trade", mode, partner: deal.partner, givePlayers: ids(deal.give, "PLAYER"), givePicks: ids(deal.give, "PICK"),
    receivePlayers: ids(deal.receive, "PLAYER"), receivePicks: ids(deal.receive, "PICK") };
}

function strength(players: TelegramPlayer[]) {
  const core = players.map((p) => p.overall).sort((a, b) => b - a).slice(0, 8);
  return core.reduce((sum, rating) => sum + rating, 0) / Math.max(1, core.length);
}

function evaluate(service: GameService, s: TelegramSnapshot, deal: Deal, live = false) {
  const { partner, give, receive } = deal;
  const parties: TradeParty[] = [
    { teamId: s.team.abbr, gives: give, receives: receive },
    { teamId: partner, gives: receive, receives: give },
  ];
  const validation = service.validateTradeOnServer(s.saveId, parties);
  const verdict = service.getAiTradeFeedback(s.saveId, parties)[0].verdict;
  // A live bid can be accepted during the short deadline grace period. New bids cannot.
  const grace = live && s.phase === "REGULAR_SEASON" && s.date > `${s.season}-02-06`;
  const issues = validation.issues.filter((i) => i.severity === "BLOCKER" && !(grace && i.code === "WINDOW"));
  const legal = !issues.length;
  const matched = validation.salaryCheck.every((c) => c.ok);
  const [left, right] = parties.map(({ teamId, gives, receives }) => {
    const { outgoing, incoming } = validation.salaryCheck.find((c) => c.partyTeamId === teamId)!;
    const before = s.league.filter((p) => p.teamId === teamId);
    const after = s.league.filter((p) => p.teamId === teamId ? !gives.some((a) => a.id === p.id) : receives.some((a) => a.id === p.id));
    return { team: teamId, outgoing, incoming, assets: gives.map((a) => cardAsset(s, a)), powerDelta: strength(after) - strength(before) };
  });
  const limits = seasonMoney(s.season);
  const after = s.cap.totalSalary + left.incoming - left.outgoing;
  const gap = limits.secondApron - after;
  const risk = [
    ...issues.slice(0, 2).map((i) => i.message),
    `${left.team} 交易后 ${money(after)}，${gap < 0 ? "超过" : "距"}第二土豪线 ${money(Math.abs(gap))}${after > limits.firstApron && gap >= 0 ? "，已超第一线" : ""}。`,
    ...(verdict.salaryImpact?.flags ?? []).map((flag) => partner + " " + flag),
  ].join(" ");
  const demand = verdict.demand?.requestedAssets;
  const reply = demand?.length ? `还需要你加上 ${demand.map((a) => label(s, a)).join(" 和 ")}，我们才考虑放人。` : verdict.feedback;
  const reason = verdict.reasons.find((r) => /球星|重建队|争冠队/.test(r));
  const feedback = [`${approach(verdict)} · ${reply}`, reason].filter(Boolean).join(" ");
  const summary = [left, right].map((side) =>
    `${side.team} 送出 ${assetNames(side.assets)}\n${money(side.outgoing)} → ${money(side.incoming)} · 前八人 OVR ${side.powerDelta > 0 ? "+" : ""}${side.powerDelta.toFixed(2)}`);
  const text = [...summary, `薪资${matched ? "已配平" : "未配平"} · 规则${legal ? "通过" : "未通过"}`, risk, feedback];
  if (grace) text.push("仅可答复原报价，已过重新出价期限。");
  return { parties, verdict, text, grace, card: { kind: "trade" as const, left, right, legal, matched, risk, feedback } };
}

function bid(n: Negotiation): Button {
  return [`${n.fromTeam} · ${approach(n.lastVerdict)} · ${n.status === "READY" ? "待成交" : "第 " + n.round + " 轮"}`,
    { kind: "negotiation", id: n.id, action: "view" }];
}

export function market(service: GameService, s: TelegramSnapshot, page = 0) {
  const open = service.listTradeNegotiations(s.saveId).filter(active).reverse();
  const entries = [
    ...s.offers.map((o) => ({
      text: `${o.fromTeam} 来电 · 用 ${o.giveNames.join("、")} 换 ${o.wantNames.join("、")}`,
      button: [`${o.fromTeam} 来电 · ${o.expiresOn ?? "待回复"}`, { kind: "incoming", id: o.id }] as Button,
    })),
    ...open.map((n) => ({
      text: `${n.fromTeam} · ${n.aiGivesNames.join("、")} 换 ${n.userGivesNames.join("、")} · ${n.expiresOn} 截止`, button: bid(n),
    })),
  ];
  const current = entries.slice(page * 6, page * 6 + 6);
  const rows = current.map((e) => [e.button]);
  const text = [`交易谈判 · ${s.date} · ${entries.length} 份报价`, ...current.map((e) => e.text)];
  rows.push(...pager("market", page, entries.length, 6));
  if (s.phase === "PLAYOFFS" || (s.phase === "REGULAR_SEASON" && s.date > `${s.season}-02-06`)) {
    text.push("新报价窗口已关闭，选秀夜重新开放。");
  } else {
    text.push("点击球员或签位发起询价。也可输入「预演把 A 换成 B」。");
    rows.push([read("从阵容询价", "roster"), read("交易签位", "picks")]);
  }
  rows.push([read("副总建议", "report"), read("薪资", "cap")]);
  return detail(text.join("\n\n"), rows);
}

function negotiation(service: GameService, s: TelegramSnapshot, id: string, result?: string) {
  const open = service.listTradeNegotiations(s.saveId).filter(active);
  const n = open.find((item) => item.id === id);
  if (!n) return detail(result ?? "这轮谈判已结束。", [[read("查看其他报价", "market")]]);
  const deal = { partner: n.fromTeam, give: n.userGives, receive: n.aiGives };
  const { text, card, verdict, grace } = evaluate(service, s, deal, true);
  const rivals = open.filter((o) => o.fromTeam !== n.fromTeam && o.userGives.some((a) => deal.give.some((b) => a.id === b.id)));
  const rows: Button[][] = [];
  if (rivals.length) text.push(`竞价 · ${[...new Set(rivals.map((o) => o.fromTeam))].join("、")} 也在追逐相同筹码，成交后会撤回。`);
  text.unshift(`${n.fromTeam} · 第 ${n.round}/${n.maxRounds} 轮 · ${n.expiresOn} 截止`);
  if (result) text.unshift(result);
  if (card.legal && verdict.accept) rows.push([["确认成交", { kind: "negotiation", id, action: "accept" }]]);
  if (!grace && n.status === "OPEN") {
    const counter = (title: string, next: Deal): Button => [title, { kind: "counter", id, deal: next }];
    if (n.history.length && n.opening) {
      rows.push([counter("退回首报 · 重新出价", { partner: n.fromTeam, give: n.opening.gives, receive: n.opening.receives })]);
    }
    const requested = verdict.demand?.requestedAssets;
    if (requested?.length) {
      rows.push([counter("按对方要价加码", { ...deal, give: [...deal.give, ...requested.map(({ kind, id }) => ({ kind, id }))] })]);
    }
    for (const round of [1, 2]) {
      const pick = s.allPicks.find((p) => p.holderTeamId === n.fromTeam && p.round === round
        && p.year >= s.season && !deal.receive.some((a) => a.id === p.id));
      if (!pick) continue;
      const asset = { kind: "PICK" as const, id: pick.id };
      rows.push([counter("再要 " + label(s, asset), { ...deal, receive: [...deal.receive, asset] })]);
    }
  }
  rows.push([["结束谈判", { kind: "negotiation", id, action: "reject" }], read("比较报价", "market")]);
  return detail(text.join("\n\n"), rows, card);
}

export function tradeDesk(service: GameService, s: TelegramSnapshot, intent: DeskAction) {
  const { saveId } = s;
  switch (intent.kind) {
    case "find": {
      const asset: TradeAsset = intent.pick ? { kind: "PICK", id: findPick(s.picks, intent.pick).id }
        : { kind: "PLAYER", id: resolvePlayer(s.roster, intent.player ?? "").id };
      const { offers } = service.requestTradeOffers(saveId, [asset]);
      const ids = new Set(offers.map((o) => o.negotiationId));
      const bids = service.listTradeNegotiations(saveId).filter((n) => ids.has(n.id) && active(n));
      const text = [`询价 · ${label(s, asset)} · ${bids.length} 队出价`];
      const rows: Button[][] = [];
      for (const n of bids) {
        text.push(`${n.fromTeam} · ${n.aiGives.map((a) => label(s, a)).join(" + ")} · ${n.expiresOn} 截止`);
        rows.push([bid(n)]);
      }
      if (!bids.length) text.push("没有球队给出可成交的报价。可更换筹码，或直接预演指定交易。");
      rows.push([read("换个球员", "roster"), read("全部谈判", "market")]);
      return detail(text.join("\n\n"), rows);
    }
    case "negotiation": {
      if (intent.action === "view") return negotiation(service, s, intent.id);
      if (intent.action === "reject") {
        service.rejectTradeNegotiation(saveId, intent.id);
        return market(service, s);
      }
      const answer = service.acceptTradeNegotiation(saveId, intent.id);
      if (!answer.accepted) return negotiation(service, s, intent.id, answer.reason);
      const rivals = [...new Set(answer.withdrawn)];
      return "谈判成交。" + (rivals.length ? ` ${rivals.join("、")} 撤回竞争报价。` : "");
    }
    case "counter": {
      const { give, receive } = intent.deal;
      const result = service.counterTradeNegotiation(saveId, intent.id, { gives: give, receives: receive });
      if (!result.validation.legal) {
        const reason = result.validation.issues.find((i) => i.severity === "BLOCKER")?.message;
        return negotiation(service, s, intent.id, `反报价未送出 · ${reason}。本轮保留。`);
      }
      const message = result.accepted ? "对方已同意反报价，等待你签字。" : result.status === "REJECTED" ? "对方拒绝了最后一轮报价，谈判结束。" : "对方拒绝了反报价，仍愿继续谈。";
      return negotiation(service, s, intent.id, message);
    }
    case "incoming": {
      const offer = s.offers.find((o) => o.id === intent.id);
      if (!offer) throw new Error("报价已失效。");
      const { text, card } = evaluate(service, s, { partner: offer.fromTeam, give: offer.wants, receive: offer.gives }, true);
      const rows: Button[][] = [];
      if (card.legal) rows.push([["接受报价", { kind: "offer", offerId: offer.id, accept: true }]]);
      rows.push([["拒绝报价", { kind: "offer", offerId: offer.id, accept: false }], read("其他报价", "market")]);
      return detail([`${offer.fromTeam} 来电 · ${offer.expiresOn ?? "等待回复"}`, ...text].join("\n\n"), rows, card);
    }
    case "offer": {
      const id = intent.offerId ?? "1";
      const offer = s.offers.find((o) => o.id === id) ?? s.offers[Number(id) - 1];
      if (!offer) throw new Error("报价已失效。");
      const answer = service.respondInboundOffer(saveId, offer.id, intent.accept);
      if (!intent.accept) return `已拒绝 ${offer.fromTeam} 的报价。`;
      return answer.accepted ? `已和 ${offer.fromTeam} 成交。` : answer.reason ?? "报价已失效。";
    }
    case "trade": {
      const deal = resolveDeal(s, intent);
      const { parties, verdict, card, text } = evaluate(service, s, deal);
      const canExecute = card.legal && verdict.accept;
      if (intent.mode === "execute" && (canExecute || intent.force)) {
        if (intent.force && !s.godMode) throw new Error("强制交易需要先开启上帝模式。");
        const result = intent.force ? service.godForceTrade(saveId, parties) : service.executeTrade(saveId, parties);
        if (!result.executed) throw new Error(result.validation.issues[0]?.message ?? "交易条件已变化。");
        return `${intent.force ? "强制交易完成" : "交易成交"} · 送出 ${assetNames(card.left.assets)}，得到 ${assetNames(card.right.assets)}。`;
      }
      const rows: Button[][] = [];
      if (canExecute) rows.push([["确认成交", proposal(deal, "execute")]]);
      const demand = verdict.demand?.requestedAssets;
      if (demand?.length) {
        const give = [...deal.give, ...demand.map(({ id, kind }) => ({ id, kind }))];
        rows.push([["按要价加码预演", proposal({ ...deal, give })]]);
      }
      if (s.godMode) rows.push([["上帝模式 · 强制成交", { ...proposal(deal, "execute"), force: true }]]);
      rows.push([read("交易谈判", "market")]);
      return detail(text.join("\n\n"), rows, card);
    }
  }
}
