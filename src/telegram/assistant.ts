import fs from "node:fs";
import { deterministicIntent, parseModelJson, type TelegramIntent } from "./intent";
import type { TelegramPlayer, TelegramSnapshot } from "./game";
import { money as salaryText, resolvePlayer } from "./players";
import { LINEUP_POSITIONS, positionFit } from "../domain/positions";
import { CBA, seasonMoney } from "../domain/salary";

export interface TelegramAssistantOptions {
  baseUrl?: string;
  model?: string;
  keyFile?: string;
  fetchImpl?: typeof fetch;
}

const SYSTEM_PROMPT = `你是这支 NBA 球队的副总经理，用中文和总经理讨论球队。记住建队方向 plan 和老板目标 goal。建议引用当前战绩、位置深度、合同或情绪，给出明确球员、取舍和下一步。只引用盘面事实，不猜测球员真实意愿。
只返回一个 JSON 对象，不要 Markdown，不要解释 JSON 以外的内容。
你只能选择这些 kind：read、advance、trade、sign、draft、rotation、offer、god、engine_action、advice、unknown。
每条消息只能产出一个动作。用户说看看、预演、试试、评估、能不能时，trade/sign 的 mode 必须是 preview；用户明确说执行、成交、接受、签下、强制执行时，才是 execute。
advance 只能推进一次。scope 只能是 AUTO、MONTH、DEADLINE、REGULAR_SEASON、PLAYOFF_ROUND、PLAYOFFS。
trade 使用 partner、givePlayers、givePicks、receivePlayers、receivePicks；数组里的名字必须来自当前盘面或用户原话。force 只有用户明确说强制执行且上帝模式已开启时才为 true。
sign 使用 player、years、avgSalary、option；option 只能是 TO 或 null。
draft 使用 action=pick 或 advance，并在 pick 时填写 player。
rotation 使用 starters 数组，必须是五人。
offer 使用 offerId、accept；如果用户说第几份报价，按盘面 offers 的顺序返回数字字符串。
god 的 action 可以是 enable、disable、injuries_on、injuries_off、heal、undo、set_rating；set_rating 需要 player、field、value，field 使用 overall、inside、finishing、threePoint、freeThrow、playmaking、rebounding、perimeterD、interiorD、potential 或 usageTendency。
engine_action 只用于 waive、extend、decline_option、exercise_option、start_new_season、match_offer，参数放在 params。
用户只是问建议时返回 advice，并在 answer 里用中文给出简短、基于盘面的回答。无法确定时返回 unknown，并在 reason 里说明还缺什么信息。`;

function readKeyFile(file: string) {
  const raw = fs.readFileSync(file, "utf8");
  try {
    const parsed = JSON.parse(raw) as { api_key?: unknown; key?: unknown };
    const key = parsed.api_key ?? parsed.key;
    if (typeof key === "string" && key.trim()) return key.trim();
  } catch {
    // Plain-text secret files are accepted for local deployments.
  }
  return raw.trim();
}

function compactSnapshot(snapshot: TelegramSnapshot) {
  return {
    team: snapshot.team,
    plan: snapshot.plan,
    goal: snapshot.gm.goalText,
    trust: snapshot.gm.trust,
    chemistry: snapshot.gm.chemistry,
    pending: snapshot.gm.pending,
    date: snapshot.date,
    season: snapshot.season,
    phase: snapshot.phase,
    godMode: snapshot.godMode,
    injuriesDisabled: snapshot.injuriesDisabled,
    cap: snapshot.cap,
    roster: snapshot.roster,
    picks: snapshot.picks.slice(0, 30),
    freeAgents: snapshot.freeAgents.slice(0, 15),
    prospects: snapshot.prospects.slice(0, 10),
    offers: snapshot.offers,
    currentPick: snapshot.draft?.nextPick,
    teams: snapshot.teams,
    events: snapshot.events.slice(0, 6),
  };
}

export const planName = { CONTENDER: "争冠", PLAYOFF: "冲季后赛", REBUILD: "年轻化重建" };

export function signingOffer(s: TelegramSnapshot, p: TelegramPlayer): Extract<TelegramIntent, { kind: "sign" }> {
  const minimum = seasonMoney(s.season).minimumSalary;
  const inSeason = s.phase === "REGULAR_SEASON";
  const years = inSeason || p.salary <= minimum && p.overall < 70 ? 1 : p.age >= 32 ? 2 : 3;
  return { kind: "sign", mode: "preview", player: p.id, years, avgSalary: inSeason ? minimum : p.salary };
}

const wingRequest = /(?:3|三)\s*(?:&|and|和)?\s*[dＤ]|能投能防的?(?:侧翼|锋线)/i;
const tradeRequest = /谁最?值得交易|(?:交易|卖掉|送走|兜售|该换)谁|谁(?:该|适合|可以)(?:卖|换|交易)/;

function marketAdvice(s: TelegramSnapshot, wings: boolean): Extract<TelegramIntent, { kind: "advice" }> {
  const open = s.phase !== "PLAYOFFS" && (s.phase !== "REGULAR_SEASON" || s.date <= `${s.season}-02-06`);
  const rebuild = s.plan === "REBUILD";
  const spare = s.roster.filter((p) => !p.noTrade && !p.injured && !s.starters.includes(p));
  const actions: [string, TelegramIntent][] = [];
  const lines: string[] = [];
  if (wings) {
    // The weaker of shooting and point-of-attack defense limits a 3-and-D role.
    const grade = (p: TelegramPlayer) => Math.min(p.ratings.threePoint, p.ratings.perimeterD)
      + (p.ratings.threePoint + p.ratings.perimeterD) / 4 - (rebuild ? Math.max(0, p.age - 25) : 0);
    const targets = [...s.league, ...s.freeAgents].filter((p) => p.teamId !== s.team.abbr && !p.injured && !p.noTrade
      && (p.position === "SG" || positionFit(p, "SF")) && p.ratings.threePoint >= 70 && p.ratings.perimeterD >= 70)
      .sort((a, b) => grade(b) - grade(a) || a.salary - b.salary);
    lines.push(`按${planName[s.plan]}思路找 3D 侧翼，我会先看三分和外防都在 70 以上的球员。`);
    for (const target of targets.slice(0, 3)) {
      const source = target.teamId ?? "自由球员";
      lines.push(`${target.name} · ${source} ${target.position} · ${target.age} 岁\n三分 ${target.ratings.threePoint} / 外防 ${target.ratings.perimeterD} · ${salaryText(target.salary)}`);
      const out = spare.filter((p) => target.salary <= p.salary * (s.cap.overFirstApron ? 1 : 1.25) && target.salary >= p.salary * 0.8)
        .sort((a, b) => a.overall - b.overall)[0];
      if (target.teamId && open && out) {
        actions.push([`预演 ${out.name} 换 ${target.name}`, { kind: "trade", mode: "preview", givePlayers: [out.id], receivePlayers: [target.id] }]);
      } else if (!target.teamId && ["REGULAR_SEASON", "FREE_AGENCY"].includes(s.phase)) {
        actions.push([`预演签约 · ${target.name}`, signingOffer(s, target)]);
      } else {
        actions.push([`查看 ${target.name}`, { kind: "player", player: target.id }]);
      }
    }
    if (!targets.length) lines.push("市场上暂时没有合适人选，可以先从球探报告找年轻侧翼。");
  } else {
    const value = (p: TelegramPlayer) => p.overall + Math.min(10, p.salary / 2) - p.morale / 10
      + (rebuild ? p.age - 25 : Math.min(3, p.yearsLeft));
    const candidate = spare.sort((a, b) => value(b) - value(a))[0];
    if (candidate) {
      const p = candidate;
      lines.push(`我会先问 ${p.name} 的行情。他是替补，${p.position}、${p.overall} OVR、${p.age} 岁，年薪 ${salaryText(p.salary)}，还剩 ${p.yearsLeft} 年，满意度 ${p.morale}。`);
      const backup = spare.find((other) => other.id !== p.id && positionFit(other, p.position));
      lines.push(backup ? `同位置还有 ${backup.name}（${backup.overall} OVR）能接手轮换。` : "这个位置替补偏薄，报价里最好带回同位置球员。");
      lines.push(rebuild ? "重建期优先要年轻球员和未来首轮。" : "以补强即战力为先，先比几家报价，再决定是否出手。");
      if (open) actions.push([`询价 · ${p.name}`, { kind: "find", player: p.id }]);
      actions.push([`查看 ${p.name}`, { kind: "player", player: p.id }]);
    } else lines.push("可交易的健康替补太少，我会先保留首发，看看能用哪些签位补强。");
  }
  if (!open) lines.push("交易窗口已关闭，选秀夜可以重新问价。");
  if (!actions.length) actions.push(["球探报告", { kind: "read", query: "prospects" }]);
  return { kind: "advice", answer: lines.join("\n\n"), actions };
}

export function advise(s: TelegramSnapshot, question = ""): Extract<TelegramIntent, { kind: "advice" }> {
  if (wingRequest.test(question)) return marketAdvice(s, true);
  if (tradeRequest.test(question)) return marketAdvice(s, false);
  const contract = question.match(/^(?:我想知道|我们|你觉得|副总[，, ]*)?(?:(?:要不要|该不该|值得|该|能否|能不能)?续约(.+?)|(.+?)(?:该不该|要不要|值得|该|能否|能不能)续约)[吗呢？?。]*$/);
  const subject = (contract?.[1] ?? contract?.[2])?.trim();
  if (subject && !/谁|哪些|怎么|建议|合同|球员/.test(subject)) {
    try {
      const p = resolvePlayer(s.roster, subject);
      const terms = p.extension;
      const lines = [`${p.name} · ${p.age} 岁 · ${p.overall} OVR · ${p.position}`,
        `年薪 ${salaryText(p.salary)}，剩 ${p.yearsLeft} 年，满意度 ${p.morale}。${p.injury ?? ""}`];
      const actions: [string, TelegramIntent][] = [[`查看 ${p.name}`, { kind: "player", player: p.id }]];
      if (terms) {
        lines.push(`续约底价 ${salaryText(terms.suggestedSalary)}，首年上限 ${salaryText(terms.maxSalary)}。`);
        if (terms.suggestedSalary > terms.maxSalary) {
          lines.push("受 140% 续约规则和顶薪限制，现在给不到底价。建议保留鸟权，等合同到期再谈。");
        } else {
          const retain = s.plan === "REBUILD" ? p.age <= 25 : s.starters.includes(p) || p.overall >= 75;
          lines.push(retain ? `他符合${planName[s.plan]}方向，建议锁定两年，合计 ${salaryText(2 * terms.suggestedSalary)}。`
            : `按${planName[s.plan]}的计划，我会先保留薪资空间，等到期前再评估他的轮换价值。`);
          actions.unshift(["预演两年续约", { kind: "extension", player: p.id }]);
        }
      } else {
        lines.push(p.option ? "优先处理球队选项。" : "提前续约需进入赛季或选秀窗口，合同剩一到两年，且本季尚未续约。");
        actions.unshift(["查看合同", { kind: "read", query: "contracts" }]);
      }
      return { kind: "advice", answer: lines.join("\n\n"), actions };
    } catch (error) {
      return { kind: "advice", answer: error instanceof Error ? error.message : "请指定队内球员。", actions: [["查看合同", { kind: "read", query: "contracts" }]] };
    }
  }
  const healthy = s.roster.filter((p) => !p.injured);
  const depth = LINEUP_POSITIONS.map((position) => {
    const options = healthy.filter((p) => positionFit(p, position));
    const second = options[1]?.overall ?? 0;
    return { position, options, score: (options[0]?.overall ?? 0) + second * 0.6 };
  }).sort((a, b) => a.score - b.score);
  const focus = /三分|射手|投射|空间型/.test(question) ? "threePoint"
    : /护筐|内防/.test(question) ? "interiorD" : /组织|控球|串联/.test(question) ? "playmaking"
    : /外防|领防/.test(question) ? "perimeterD" : /篮板/.test(question) ? "rebounding" : undefined;
  const skills = { threePoint: "三分", interiorD: "内防", playmaking: "组织", perimeterD: "外防", rebounding: "篮板" };
  const { position, options } = depth[0];
  const rebuild = s.plan === "REBUILD";
  const grade = (p: TelegramPlayer) => {
    const value = rebuild ? (p.potential ?? p.overall) - Math.max(0, p.age - 24) : p.overall;
    return focus ? value * 0.4 + p.ratings[focus] * 0.6 : value;
  };
  const fits = (p: TelegramPlayer) => focus ? p.ratings[focus] >= 75 : positionFit(p, position) > 0;
  const expiring = s.roster.filter((p) => p.extension).sort((a, b) => grade(b) - grade(a));
  const lines = [`${s.team.abbr} · ${planName[s.plan]}  /  ${s.team.wins} 胜 ${s.team.losses} 负`,
    `老板目标 · ${s.gm.goalText}，信任 ${s.gm.trust}，化学反应 ${s.gm.chemistry}。`,
    `${position} 最缺人。能打这个位置的健康球员 ${options.length} 名${options.length ? "，前两位是 " + options.slice(0, 2).map((p) => `${p.name} ${p.overall}`).join("、") : ""}。`];
  const actions: [string, TelegramIntent][] = [];
  if (focus) {
    const best = [...healthy].sort((a, b) => b.ratings[focus] - a.ratings[focus])[0];
    if (best) lines.push(`队内${skills[focus]}最强的是 ${best.name}（${best.ratings[focus]}），健康阵容中有 ${healthy.filter(fits).length} 人达到 75。`);
  }
  const money = seasonMoney(s.season);
  const space = s.cap.capSpace;
  const over = s.cap.overSecondApron;
  if (over) lines.push("已过第二土豪线，不能打包多人工资，回收薪资要压在送出额内。");
  else lines.push(`${space >= 0 ? "帽下空间" : "超帽"} ${Math.abs(space).toFixed(1)}M，距第二土豪线 ${(money.secondApron - s.cap.totalSalary).toFixed(1)}M。`);
  const extend = expiring.find((p) => p.extension!.suggestedSalary <= p.extension!.maxSalary);
  if (expiring[0] && expiring[0] !== extend) {
    const p = expiring[0];
    lines.push(`${p.name} 要 ${p.extension!.suggestedSalary}M，续约上限 ${p.extension!.maxSalary}M，留到自由市场争取鸟权续签。`);
  }
  if (extend) {
    lines.push(`优先留 ${extend.name}，${extend.age} 岁、${extend.overall} OVR，剩 ${extend.yearsLeft} 年。可谈 2 年，每年 ${extend.extension!.suggestedSalary}M。`);
    actions.push([`预演续约 · ${extend.name}`, { kind: "extension", player: extend.id }]);
  }
  const tradeOpen = s.phase !== "PLAYOFFS" && (s.phase !== "REGULAR_SEASON" || s.date <= `${s.season}-02-06`);
  if (tradeOpen) {
    const reserve = s.roster.filter((p) => !p.noTrade && p.id !== extend?.id && !p.injured && !fits(p)
      && p.overall >= 65 && !s.starters.includes(p) && (!rebuild || p.age >= 26));
    reserve.sort((a, b) => a.morale - b.morale || b.age - a.age || a.yearsLeft - b.yearsLeft);
    const targets = s.league.filter((p) => p.teamId !== s.team.abbr && !p.injured && !p.noTrade && fits(p)
      && (!rebuild || p.age <= 25)).sort((a, b) => grade(b) - grade(a));
    const deals = reserve.map((out) => ({
      out, target: targets.find((p) => p.salary <= out.salary * (s.cap.overFirstApron ? 1 : 1.25) && p.salary >= out.salary * 0.8),
    }));
    const candidate = deals.find((d) => d.target) ?? deals[0];
    if (candidate) {
      const { out, target } = candidate;
      const need = focus ? skills[focus] : position + " 轮换";
      lines.push(`用替补 ${out.name}（${out.age} 岁，${out.salary}M，满意度 ${out.morale}）询价，${rebuild ? "换回年轻人或远期签" : "补强" + need}。`);
      if (target) {
        const delta = target.salary - out.salary;
        const impact = delta === 0 ? "薪资持平" : (delta > 0 ? "多占" : "腾出") + Math.abs(delta).toFixed(2) + "M";
        lines.push(`先问 ${target.teamId} 的 ${target.name}，${target.age} 岁、${target.position}、${target.overall} OVR${focus ? "、" + skills[focus] + " " + target.ratings[focus] : ""}。年薪 ${target.salary}M，${impact}。`);
        actions.push([`预演交易 · ${target.name}`, { kind: "trade", mode: "preview", givePlayers: [out.id], receivePlayers: [target.id] }]);
      }
      actions.push([`询价 · ${out.name}`, { kind: "find", player: out.id }]);
    }
  } else if (/换|交易/.test(question)) {
    lines.push("当前交易窗口已关闭，选秀夜可以重新问价。");
  }
  if (s.phase === "FREE_AGENCY" || s.phase === "REGULAR_SEASON") {
    const budget = !s.cap.overCap ? space : s.cap.overFirstApron || s.mleUsed ? money.minimumSalary : money.midLevelException;
    const full = s.roster.length >= (s.phase === "REGULAR_SEASON" ? CBA.maxRosterSize : CBA.offseasonRosterMax);
    const target = !full && s.freeAgents.filter((p) => fits(p) && (s.phase === "REGULAR_SEASON" || p.bird || p.salary <= budget))
      .sort((a, b) => grade(b) - grade(a))[0];
    if (target) {
      const offer = signingOffer(s, target);
      lines.push(`自由市场可试 ${target.name}，${target.position}、${target.overall} OVR，${offer.years} 年每年 ${offer.avgSalary}M。`);
      actions.push([`预演签约 · ${target.name}`, offer]);
    }
  }
  if (s.phase === "DRAFT" || /新秀|选秀/.test(question)) {
    const target = s.prospects.find(fits);
    if (target) {
      lines.push(`球探建议关注 ${target.name}，预计上限区间 ${target.scouting?.floor}–${target.scouting?.ceiling}。`);
      actions.push([`球探卡 · ${target.name}`, { kind: "player", player: target.id, source: "prospects" }]);
    }
  }
  if (s.phase === "PLAYOFFS") actions.push(["调整对位与轮换", { kind: "read", query: "tactics" }]);
  const priority = /交易|询价|换谁/.test(question) ? "trade" : /自由|签下|签约/.test(question) ? "sign" : "extension";
  actions.sort((a, b) => Number(b[1].kind === priority) - Number(a[1].kind === priority));
  return { kind: "advice", answer: lines.join("\n\n"), actions };
}

export class TelegramAssistant {
  readonly baseUrl: string;
  readonly model: string;
  readonly keyFile?: string;
  readonly fetchImpl: typeof fetch;

  constructor(options: TelegramAssistantOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.NBA2K_MODEL_BASE_URL ?? "http://127.0.0.1:3425/v1").replace(/\/$/, "");
    this.model = options.model ?? process.env.NBA2K_MODEL_NAME ?? "workbuddy-ai/deepseek-v4.1-flash";
    this.keyFile = options.keyFile ?? process.env.NBA2K_MODEL_KEY_FILE;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async interpret(text: string, snapshot: TelegramSnapshot): Promise<TelegramIntent> {
    if (wingRequest.test(text) || tradeRequest.test(text)) return advise(snapshot, text);
    const direct = deterministicIntent(text);
    if (direct) return direct;
    const local = () => advise(snapshot, text);
    if (/分析|短板|建议|补强|交易方向|该换谁|续约|怎么建队|怎么补|怎么办|副总|护筐|射手|领防|篮板/.test(text)) return local();
    if (!this.keyFile) return local();
    try {
      const intent = await this.modelIntent(text, snapshot);
      if (intent.kind === "unknown") return local();
      if (intent.kind === "advice") return { ...intent, actions: local().actions };
      if (intent.kind === "trade") return { ...intent, force: false, mode: "preview" };
      if (intent.kind === "sign") return { ...intent, mode: "preview" };
      if (intent.kind === "god") return { kind: "read", query: "god" };
      if (intent.kind !== "read") {
        if (/是否|建议|能不能|要不要|如果|不要|[?？]/.test(text)) return local();
        return { kind: "advice", answer: `请核对操作 · ${text}`, actions: [["确认操作", intent]] };
      }
      return intent;
    } catch {
      return local();
    }
  }

  private async modelIntent(text: string, snapshot: TelegramSnapshot): Promise<TelegramIntent> {
    const apiKey = readKeyFile(this.keyFile!);
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        max_tokens: 1200,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `当前盘面：${JSON.stringify(compactSnapshot(snapshot))}\n\n用户消息：${text.slice(0, 8000)}` },
        ],
      }),
    });
    if (!response.ok) throw new Error(`模型请求失败（HTTP ${response.status}）`);
    const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") return { kind: "unknown", reason: "模型没有返回明确的动作。" };
    return parseModelJson(content);
  }
}
