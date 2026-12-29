import type { TelegramPick } from "./game";

export const TEAM_NAMES: Record<string, string> = {
  ATL: "老鹰", BOS: "凯尔特人", BKN: "篮网", CHA: "黄蜂", CHI: "公牛", CLE: "骑士", DAL: "独行侠",
  DEN: "掘金", DET: "活塞", GSW: "勇士", HOU: "火箭", IND: "步行者", LAC: "快船", LAL: "湖人",
  MEM: "灰熊", MIA: "热火", MIL: "雄鹿", MIN: "森林狼", NOP: "鹈鹕", NYK: "尼克斯", OKC: "雷霆",
  ORL: "魔术", PHI: "76人", PHX: "太阳", POR: "开拓者", SAC: "国王", SAS: "马刺", TOR: "猛龙",
  UTA: "爵士", WAS: "奇才",
};

export const shortId = (value: string) => value.slice(value.indexOf(":") + 1);
export const norm = (value: string) => value.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
export const money = (value: number) => `${Number(value.toFixed(2))}M`;

const aliases: Record<string, string> = {
  约基奇: "Nikola Jokic", 约老师: "Nikola Jokic", 詹姆斯: "LeBron James", 库里: "Stephen Curry", 巴特勒: "Jimmy Butler",
  东契奇: "Luka Doncic", 杜兰特: "Kevin Durant", 字母哥: "Giannis Antetokounmpo", 亚历山大: "Shai Gilgeous-Alexander",
  文班亚马: "Victor Wembanyama", 文班: "Victor Wembanyama", 爱德华兹: "Anthony Edwards", 哈登: "James Harden",
  塔图姆: "Jayson Tatum", 布伦森: "Jalen Brunson", 恩比德: "Joel Embiid", 里夫斯: "Austin Reaves",
  切特: "Chet Holmgren", 霍姆格伦: "Chet Holmgren", sga: "Shai Gilgeous-Alexander",
};

export function resolvePlayer<T extends { id: string; name: string }>(rows: T[], input: string) {
  const value = norm(aliases[input.trim().toLowerCase()] ?? input);
  const byId = rows.find((p) => p.id === input);
  if (byId) return byId;
  const exact = rows.filter((p) => norm(p.name) === value);
  const matches = exact.length ? exact : rows.filter((p) => value && norm(p.name).includes(value));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`请用全名指定球员。${matches.slice(0, 5).map((p) => p.name).join("、")}`);
  throw new Error(`找不到「${input}」，可从阵容或球探名单点选。`);
}

export function findPick(rows: TelegramPick[], input: string) {
  const byId = rows.find((pick) => pick.id === input);
  if (byId) return byId;
  const year = input.match(/20\d{2}/)?.[0];
  const round = /二轮|次轮|r2|round\s*2/i.test(input) ? 2 : /首轮|一轮|r1|round\s*1/i.test(input) ? 1 : undefined;
  const team = Object.entries(TEAM_NAMES).find(([abbr, name]) => input.toUpperCase().includes(abbr) || input.includes(name))?.[0];
  const matches = rows.filter((p) => (!year || p.year === Number(year)) && (!round || p.round === round) && (!team || team === p.originalTeamId));
  if (matches.length === 1 && (year || round || team)) return matches[0];
  throw new Error(`请写清选秀权的年份、原球队及轮次，例如 2029 OKC 首轮。`);
}
