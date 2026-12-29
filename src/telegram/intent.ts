import type { TradeAsset } from "../domain/types";
import type { GameService } from "../core";

export type TeamPlan = "CONTENDER" | "PLAYOFF" | "REBUILD";
export type Tactics = Parameters<GameService["setGmTactics"]>[1];
export interface Deal {
  partner: string;
  give: TradeAsset[];
  receive: TradeAsset[];
}
export type ReadQuery =
  | "status"
  | "roster"
  | "cap"
  | "picks"
  | "events"
  | "free_agents"
  | "prospects"
  | "report"
  | "market"
  | "history"
  | "honor"
  | "tactics"
  | "bracket"
  | "lottery"
  | "god"
  | "contracts";

export type AdvanceScope = "AUTO" | "NEXT_GAME" | "DAY" | "WEEK" | "MONTH" | "DEADLINE" | "REGULAR_SEASON" | "PLAYOFF_ROUND" | "PLAYOFFS";

export type TelegramIntent =
  | { kind: "read"; query: ReadQuery; page?: number }
  | { kind: "recap"; box?: boolean }
  | { kind: "player"; player: string; source?: "roster" | "free_agents" | "prospects"; page?: number }
  | { kind: "plan"; goal: TeamPlan }
  | { kind: "choose"; decision: string; choice: string }
  | { kind: "tactics"; tactics: Tactics }
  | { kind: "scheme"; scheme: Parameters<GameService["setGmScheme"]>[1] }
  | { kind: "load"; player: string; mode?: Parameters<GameService["setPlayerLoad"]>[2] }
  | { kind: "scout"; player: string; page?: number }
  | { kind: "package"; id: string; confirm?: boolean }
  | { kind: "honor"; player: string; retire: boolean }
  | { kind: "bid"; id?: string; round?: number; action: "view" | Parameters<GameService["respondFaBid"]>[3] }
  | { kind: "find"; player?: string; pick?: string }
  | { kind: "negotiation"; id: string; action: "view" | "accept" | "reject" }
  | { kind: "counter"; id: string; deal: Deal }
  | { kind: "extension"; player: string }
  | { kind: "release"; player: string }
  | { kind: "incoming"; id: string }
  | { kind: "starter"; player: string; slot?: number }
  | { kind: "advance"; scope: AdvanceScope }
  | {
      kind: "trade";
      mode: "preview" | "execute";
      partner?: string;
      givePlayers?: string[];
      givePicks?: string[];
      receivePlayers?: string[];
      receivePicks?: string[];
      force?: boolean;
    }
  | {
      kind: "sign";
      mode: "preview" | "execute";
      player?: string;
      years?: number;
      avgSalary?: number;
      option?: "TO" | null;
    }
  | { kind: "draft"; action: "pick" | "advance"; player?: string }
  | { kind: "rotation"; starters: string[]; minutes?: Record<string, number> }
  | { kind: "offer"; offerId?: string; accept: boolean }
  | {
      kind: "god";
      action: "enable" | "disable" | "injuries_on" | "injuries_off" | "heal" | "undo" | "set_rating";
      player?: string;
      field?: "overall" | "inside" | "finishing" | "threePoint" | "freeThrow" | "playmaking" | "rebounding" | "perimeterD" | "interiorD" | "potential" | "usageTendency";
      value?: number;
    }
  | { kind: "engine_action"; action: "waive" | "extend" | "decline_option" | "exercise_option" | "start_new_season" | "match_offer"; params: Record<string, unknown> }
  | { kind: "advice"; answer: string; actions?: [string, TelegramIntent][] }
  | { kind: "unknown"; reason?: string };

const READ_ALIASES: Record<string, ReadQuery> = {
  status: "status",
  状态: "status",
  现状: "status",
  盘面: "status",
  roster: "roster",
  阵容: "roster",
  球员: "roster",
  薪资: "cap",
  薪资空间: "cap",
  轮换: "tactics",
  轮换与体系: "tactics",
  名宿殿堂: "honor",
  队史名宿: "honor",
  退役球衣: "honor",
  冠军旗帜: "honor",
  帽空间: "cap",
  工资帽: "cap",
  cap: "cap",
  选秀权: "picks",
  签位: "picks",
  picks: "picks",
  事件: "events",
  日志: "events",
  events: "events",
  自由市场: "free_agents",
  自由球员: "free_agents",
  free_agents: "free_agents",
  新秀: "prospects",
  选秀池: "prospects",
  prospects: "prospects",
  报告: "report",
  球队报告: "report",
  report: "report",
  球探报告: "prospects",
  交易: "market",
  交易市场: "market",
  交易谈判: "market",
  报价: "market",
  头条: "events",
  联盟新闻: "events",
  王朝: "history",
  王朝荣誉: "history",
  history: "history",
  荣誉: "history",
  王朝编年史: "history",
  荣誉殿堂: "history",
  季后赛对阵: "bracket",
  对阵树: "bracket",
  乐透: "lottery",
  乐透抽签: "lottery",
  战术: "tactics",
  合同: "contracts",
  上帝模式: "god",
  战报: "status",
};

const NUMBER_WORDS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5 };

const GOD_RATING_ALIASES: Record<string, "overall" | "inside" | "finishing" | "threePoint" | "freeThrow" | "playmaking" | "rebounding" | "perimeterD" | "interiorD" | "potential" | "usageTendency"> = {
  综合: "overall",
  综合评分: "overall",
  总评: "overall",
  评分: "overall",
  能力值: "overall",
  篮下: "inside",
  终结: "finishing",
  投射: "threePoint",
  三分: "threePoint",
  罚球: "freeThrow",
  组织: "playmaking",
  篮板: "rebounding",
  外防: "perimeterD",
  内防: "interiorD",
  潜力: "potential",
  球权: "usageTendency",
  球权倾向: "usageTendency",
};

function parseGodRating(text: string): TelegramIntent | null {
  const fields = Object.keys(GOD_RATING_ALIASES).sort((a, b) => b.length - a.length).join("|");
  const match = text.match(new RegExp(`^(?:把|将)?\\s*(.+?)\\s*(?:的)?\\s*(${fields})\\s*(?:调整为|调到|改为|改成|设为|设置为|变成|到|为)\\s*(\\d+(?:\\.\\d+)?)\\s*%?\\s*[。.!！]?$`));
  if (!match) return null;
  const value = Number(match[3]);
  if (!Number.isFinite(value)) return null;
  const field = GOD_RATING_ALIASES[match[2]];
  return { kind: "god", action: "set_rating", player: match[1].trim(), field, value };
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function arrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(textOf).filter(Boolean);
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const match = value.match(/\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : undefined;
}

function parseAdvance(text: string): TelegramIntent | null {
  if (/^(?:下一场|打下一场|模拟下一场)$/.test(text)) return { kind: "advance", scope: "NEXT_GAME" };
  if (/^推进一周$/.test(text)) return { kind: "advance", scope: "WEEK" };
  if (/^(?:打完|打完整个|推进完|一直到|推进到)\s*(?:整个)?常规赛(?:结束)?/.test(text)) {
    return { kind: "advance", scope: "REGULAR_SEASON" };
  }
  if (/^(?:打完整个|打完|全部|一路打完)\s*(?:季后赛|季后赛吧)/.test(text)) {
    return { kind: "advance", scope: "PLAYOFFS" };
  }
  if (/^(?:打一轮|打下一轮|下一轮季后赛|继续季后赛)/.test(text)) {
    return { kind: "advance", scope: "PLAYOFF_ROUND" };
  }
  if (/^(?:推进到?|到|走到)\s*(?:交易截止日|交易截止|截止日|交易日)/.test(text)) {
    return { kind: "advance", scope: "DEADLINE" };
  }
  if (/^(?:推进(?:一个)?月|推进到\s*(?:下个)?月|推进到\s*\d{1,2}\s*月)/.test(text)) {
    return { kind: "advance", scope: "MONTH" };
  }
  if (/^(?:继续|推进|往前走|下一步|到下个决策点)[。！!，,；;\s]*$/i.test(text)) {
    return { kind: "advance", scope: "AUTO" };
  }
  return null;
}

function tradeSide(input: string) {
  const assets = input.split(/[+＋、,，]/).map((s) => s.trim()).filter(Boolean);
  const pick = /(?:首轮|次轮|二轮|一轮|签位|pk-|\b(?:r|round)\s*[12]\b)/i;
  return { players: assets.filter((s) => !pick.test(s)), picks: assets.filter((s) => pick.test(s)) };
}

function marketIntent(text: string): TelegramIntent | null {
  const find = text.match(/^(?:询价|兜售|挂牌|看看?送出|如果送出)\s*(.+?)(?:能换到什么|能换谁|的报价)?[？?]?$/);
  if (find) return /(?:首轮|次轮|二轮|\b(?:r|round)\s*[12]\b)/i.test(find[1]) ? { kind: "find", pick: find[1].trim() } : { kind: "find", player: find[1].trim() };

  const trade = text.match(/^(预演|评估|试试|强制执行|强制交易|执行交易|直接交易|成交|执行)?\s*(?:交易)?(?:把|用|送出)?\s*(.+?)\s*(?:换成|换回|换来|换取|换)\s*(.+?)$/);
  if (trade && !/[？?]|能否|能不能|该不该|怎么|值得|如果|要不要|不要/.test(text)) {
    const give = tradeSide(trade[2]);
    const receive = tradeSide(trade[3]);
    const force = !!trade[1]?.startsWith("强制");
    const execute = force || ["执行交易", "直接交易", "成交", "执行"].includes(trade[1]);
    return { kind: "trade", mode: execute ? "execute" : "preview", givePlayers: give.players, givePicks: give.picks,
      receivePlayers: receive.players, receivePicks: receive.picks, force };
  }

  const sign = text.match(/^(预演|评估|试试|直接|执行)?\s*(?:(?:签下|签约)\s*)?(.+?)?[，,\s]*([一二两三四五]|\d+)\s*年[，,\s]*(?:年薪)?\s*(\d+(?:\.\d+)?)\s*(?:M|百万)\s*(?:签下|签约)?\s*(.*?)$/i);
  if (sign && /签下|签约/.test(text) && !!sign[2] !== !!sign[5]) {
    return { kind: "sign", mode: /^(?:直接|执行|签下|签约)/.test(text) ? "execute" : "preview",
      player: (sign[2] || sign[5]).trim(), years: parseContractNumber(sign[3]), avgSalary: Number(sign[4]) };
  }
  return null;
}

export function deterministicIntent(input: string): TelegramIntent | null {
  const text = input.trim().replace(/[。!！]+$/, "");
  if (!text) return { kind: "unknown", reason: "请告诉我你想查看什么或做什么。" };

  const readText = text.replace(/[？?]+$/, "").replace(/^(?:查看|查|看看?|显示)\s*/, "");
  const readKey = Object.keys(READ_ALIASES).find((key) => readText === key);
  if (readKey) return { kind: "read", query: READ_ALIASES[readKey] };
  if (/^(?:帮我|给我)?(?:查看|看看?|回顾|查下)?(?:刚才那场|刚刚那场|上一?场|最近一场|刚打完的比赛)(?:比赛)?(?:的)?(?:数据|战报|比分|统计|表现|回放)?[呢吗？?]*$/.test(text)) {
    return { kind: "recap" };
  }
  if (/^(?:看|查看|看看)?全场数据$/.test(text)) return { kind: "recap", box: true };

  if (/^(?:开始|进入|开启)新赛季$/.test(text)) return { kind: "engine_action", action: "start_new_season", params: {} };
  if (/^(?:继续选秀|到我的签位|推进选秀)$/.test(text)) return { kind: "draft", action: "advance" };
  const draft = text.match(/^(?:选中|选下|选秀选择|选(?!秀))\s*([^？?]+)$/);
  if (draft) return { kind: "draft", action: "pick", player: draft[1] };
  const player = text.match(/^(?:球员卡|查看球员|看球员|球探报告|查看|看看|看)\s*(.+?)(?:的球员卡|的能力|的报告)?$/);
  if (player && !/换|送出|交易|建议|补强|分析|阵容|薪资|短板|续约/.test(text)) return { kind: "player", player: player[1] };
  const plan = text.match(/^(?:建队方向[为是]?|我想|我们要|我要|改为|目标)\s*(争冠|摆烂|重建|年轻化|季后赛|冲击季后赛)$/);
  if (plan) return { kind: "plan", goal: /重建|年轻|摆烂/.test(plan[1]) ? "REBUILD" : plan[1] === "争冠" ? "CONTENDER" : "PLAYOFF" };
  if (!/[？?]|别|不要|能否|怎么|是否|如果|建议|可以吗|要不要/.test(text)) {
    const strategy = text.replace(/^(?:切到|切换到|改打|打|改成|切换为)\s*/, "");
    if (/^(?:五小跑轰|七秒进攻|跑轰|seven seconds)$/i.test(strategy)) return { kind: "scheme", scheme: "seven" };
    if (/^(?:五外空间|空间进攻|pace & space)$/i.test(strategy)) return { kind: "scheme", scheme: "space" };
    if (/^(?:铁血防守|绞肉机|grit & grind)$/i.test(strategy)) return { kind: "scheme", scheme: "grit" };
    if (/^(?:双塔|双塔内线|twin towers)$/i.test(strategy)) return { kind: "scheme", scheme: "twin" };
    const load = text.match(/^(?:让|给|安排)?\s*(.+?)\s*(背靠背轮休|轮休|负荷管理|全力冲刺|常规轮换)$/);
    if (load) return { kind: "load", player: load[1].trim(), mode: load[2] === "全力冲刺" ? "push" : load[2] === "常规轮换" ? "normal" : "manage" };
    const workout = text.match(/^(?:试训|考察)\s*(.+)$/);
    if (workout) return { kind: "scout", player: workout[1] };
    if (text === "加价") return { kind: "bid", action: "raise" };
    if (/^(?:给|加)?球员选项$/.test(text)) return { kind: "bid", action: "option" };
    if (text === "承诺战术核心") return { kind: "bid", action: "core" };
    if (text === "退出竞价") return { kind: "bid", action: "withdraw" };
    if (text === "维持报价") return { kind: "bid", action: "hold" };
  }
  const market = marketIntent(text);
  if (market) return market;
  if (/[？?]|别|不要|能否|怎么|是否|如果|建议|可以吗|要不要/.test(text)) return null;
  const signByName = text.match(/^(?:直接|执行)?签(?:下|约)\s*([^，,\d]+)$/);
  if (signByName) return { kind: "sign", mode: "execute", player: signByName[1].trim() };
  const advance = parseAdvance(text);
  if (advance) return advance;

  if (/^(?:帮助|玩法|菜单|help)$/i.test(text)) return { kind: "read", query: "status" };

  if (/^(?:开启|打开|启用|开)\s*(?:上帝模式|god mode)|^上帝模式\s*(?:开启|打开|开)/i.test(text)) {
    return { kind: "god", action: "enable" };
  }
  if (/^(?:关闭|关掉|禁用|关)\s*(?:上帝模式|god mode)|^上帝模式\s*(?:关闭|关)/i.test(text)) {
    return { kind: "god", action: "disable" };
  }
  const godRating = parseGodRating(text);
  if (godRating) return godRating;
  if (/^(?:无伤病(?:模式)?|开启无伤病(?:模式)?|关闭伤病|不生成伤病|停止伤病)$/.test(text)) {
    return { kind: "god", action: "injuries_on" };
  }
  if (/^(?:恢复伤病|开启伤病|生成伤病|关闭无伤病(?:模式)?)$/.test(text)) {
    return { kind: "god", action: "injuries_off" };
  }
  if (/(?:清除|治好|全部恢复).*(?:伤病|受伤)|(?:伤病|受伤).*(?:清除|治好|全部恢复)/.test(text)) {
    return { kind: "god", action: "heal" };
  }
  if (/^(?:撤销|回滚)(?:.*(?:上帝|刚才|上一步).*)?$/.test(text)) {
    return { kind: "god", action: "undo" };
  }

  const offer = text.match(/^(?:接受|同意|接下)\s*(?:第\s*)?(\d+)?\s*(?:份|个)?(?:交易)?报价/);
  if (offer) return { kind: "offer", offerId: offer[1], accept: true };
  const rejectOffer = text.match(/^(?:拒绝|不要|放弃)\s*(?:第\s*)?(\d+)?\s*(?:份|个)?(?:交易)?报价/);
  if (rejectOffer) return { kind: "offer", offerId: rejectOffer[1], accept: false };

  return null;
}

function normaliseRead(value: unknown): ReadQuery | null {
  const raw = textOf(value).toLowerCase();
  return READ_ALIASES[raw] ?? READ_ALIASES[textOf(value)] ?? null;
}

function normaliseAdvance(value: unknown): AdvanceScope | null {
  const raw = textOf(value).toUpperCase().replace(/-/g, "_");
  if (["AUTO", "MONTH", "DEADLINE", "REGULAR_SEASON", "PLAYOFF_ROUND", "PLAYOFFS"].includes(raw)) {
    return raw as AdvanceScope;
  }
  return null;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Convert one model JSON object into the small command union used by the gateway. */
export function normaliseModelIntent(value: unknown): TelegramIntent {
  const object = jsonObject(value);
  if (!object) return { kind: "unknown", reason: "我没有得到可执行的明确指令。" };
  const kind = textOf(object.kind).toLowerCase();

  if (kind === "read") {
    const query = normaliseRead(object.query);
    return query ? { kind: "read", query } : { kind: "unknown", reason: "我不知道你想查看哪一部分。" };
  }
  if (kind === "advance") {
    const scope = normaliseAdvance(object.scope);
    return scope ? { kind: "advance", scope } : { kind: "unknown", reason: "请说明推进一个月、到交易截止日或打一轮季后赛。" };
  }
  if (kind === "trade") {
    const mode = textOf(object.mode).toLowerCase() === "execute" ? "execute" : "preview";
    return {
      kind: "trade",
      mode,
      partner: textOf(object.partner) || undefined,
      givePlayers: arrayOf(object.givePlayers),
      givePicks: arrayOf(object.givePicks),
      receivePlayers: arrayOf(object.receivePlayers),
      receivePicks: arrayOf(object.receivePicks),
      force: object.force === true,
    };
  }
  if (kind === "sign") {
    const option = textOf(object.option).toUpperCase() === "TO" ? "TO" : object.option === null ? null : undefined;
    return {
      kind: "sign",
      mode: textOf(object.mode).toLowerCase() === "execute" ? "execute" : "preview",
      player: textOf(object.player) || undefined,
      years: numberOf(object.years),
      avgSalary: numberOf(object.avgSalary ?? object.salary),
      option,
    };
  }
  if (kind === "draft") {
    const action = textOf(object.action).toLowerCase() === "pick" ? "pick" : "advance";
    return { kind: "draft", action, player: textOf(object.player) || undefined };
  }
  if (kind === "rotation") {
    const minutesObject = jsonObject(object.minutes);
    const minutes = minutesObject
      ? Object.fromEntries(Object.entries(minutesObject).flatMap(([key, val]) => {
          const n = numberOf(val);
          return n === undefined ? [] : [[key, n]];
        }))
      : undefined;
    return { kind: "rotation", starters: arrayOf(object.starters), minutes };
  }
  if (kind === "offer") {
    return { kind: "offer", offerId: textOf(object.offerId) || undefined, accept: object.accept !== false };
  }
  if (kind === "god") {
    const actions = new Set(["enable", "disable", "injuries_on", "injuries_off", "heal", "undo", "set_rating"]);
    const action = textOf(object.action).toLowerCase().replace(/-/g, "_");
    if (!actions.has(action)) return { kind: "unknown", reason: "上帝模式只支持开关、伤病、撤销和调整球员能力值。" };
    if (action === "set_rating") {
      const player = textOf(object.player);
      const rawField = textOf(object.field);
      const directFields = new Set(["overall", "inside", "finishing", "threePoint", "freeThrow", "playmaking", "rebounding", "perimeterD", "interiorD", "potential", "usageTendency"]);
      const field = GOD_RATING_ALIASES[rawField] ?? (directFields.has(rawField) ? rawField as "overall" : undefined);
      const value = numberOf(object.value);
      return player && value !== undefined && field
        ? { kind: "god", action: "set_rating", player, field, value }
        : { kind: "unknown", reason: "调整能力值需要球员、数值字段和目标值。" };
    }
    return { kind: "god", action: action as "enable" | "disable" | "injuries_on" | "injuries_off" | "heal" | "undo" };
  }
  if (kind === "engine_action") {
    const action = textOf(object.action).toLowerCase();
    const allowed = new Set(["waive", "extend", "decline_option", "exercise_option", "start_new_season", "match_offer"]);
    return allowed.has(action)
      ? { kind: "engine_action", action: action as "waive" | "extend" | "decline_option" | "exercise_option" | "start_new_season" | "match_offer", params: jsonObject(object.params) ?? {} }
      : { kind: "unknown", reason: "这个动作暂时不在 Telegram 的简化操作里。" };
  }
  if (kind === "advice") {
    return { kind: "advice", answer: textOf(object.answer ?? object.reply) || "我可以根据当前盘面给你交易、阵容、签约或选秀建议。" };
  }
  return { kind: "unknown", reason: textOf(object.reason ?? object.question) || "我没有识别出一个明确的游戏动作。" };
}

export function parseModelJson(content: string): TelegramIntent {
  const trimmed = content.trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return { kind: "unknown", reason: "模型没有返回明确的 JSON 指令。" };
  try {
    return normaliseModelIntent(JSON.parse(trimmed.slice(start, end + 1)));
  } catch {
    return { kind: "unknown", reason: "模型返回的指令格式不完整，请换一种说法。" };
  }
}

export function parseContractNumber(value: string): number | undefined {
  const match = value.match(/([一二两三四五]|\d+(?:\.\d+)?)/);
  if (!match) return undefined;
  return NUMBER_WORDS[match[1]] ?? Number(match[1]);
}
