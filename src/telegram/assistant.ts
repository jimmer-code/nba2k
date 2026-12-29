import fs from "node:fs";
import { deterministicIntent, parseModelJson, type TelegramIntent } from "./intent";
import type { TelegramSnapshot } from "./game";

export interface TelegramAssistantOptions {
  baseUrl?: string;
  model?: string;
  keyFile?: string;
  fetchImpl?: typeof fetch;
}

const SYSTEM_PROMPT = `你是一个 NBA2K GM Telegram 游戏的自然语言解析器。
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
    date: snapshot.date,
    season: snapshot.season,
    phase: snapshot.phase,
    godMode: snapshot.godMode,
    injuriesDisabled: snapshot.injuriesDisabled,
    cap: snapshot.cap,
    roster: snapshot.roster,
    picks: snapshot.picks.slice(0, 30),
    freeAgents: snapshot.freeAgents,
    prospects: snapshot.prospects,
    offers: snapshot.offers,
    draft: snapshot.draft,
    teams: snapshot.teams,
    events: snapshot.events.slice(0, 6),
  };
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
    const direct = deterministicIntent(text);
    if (direct) return direct;
    if (!this.keyFile) return { kind: "unknown", reason: "这句话需要自然语言助理，但当前没有配置模型密钥。请使用“看阵容”“继续”或“开启上帝模式”等明确说法。" };

    let apiKey: string;
    try {
      apiKey = readKeyFile(this.keyFile);
    } catch {
      return { kind: "unknown", reason: "自然语言助理的密钥文件不可读。你仍可以使用明确的状态、推进和上帝模式指令。" };
    }
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(75_000),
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
