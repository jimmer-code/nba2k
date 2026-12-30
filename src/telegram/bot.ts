import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { TelegramAssistant } from "./assistant";
import type { BroadcastCard } from "./cards";
import { helpText, TelegramGame } from "./game";
import type { ReadQuery, TelegramIntent } from "./intent";
import { TEAM_NAMES } from "./players";
import { detail, home, read, type Screen } from "./screens";

type Action = TelegramIntent | { kind: "new"; team: string };
interface View {
  text: string;
  caption?: string;
  rows: [string, Action][][];
  card?: BroadcastCard;
  highlight?: BroadcastCard;
}
interface Panel {
  messageId: number;
  photo: boolean;
  saveId: string | null;
  actions: Map<string, Action>;
}

interface TelegramUser {
  id: number;
}

interface TelegramChat {
  id: number;
  type: string;
}

interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramConfig {
  token: string;
  ownerId: string;
  statePath: string;
  modelKeyFile?: string;
  modelBaseUrl?: string;
  modelName?: string;
  pollingTimeout: number;
}

function secretValue(file: string) {
  const raw = fs.readFileSync(file, "utf8").trim();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const key of ["bot_token", "token", "telegram_token", "api_key", "key"]) {
      if (typeof parsed[key] === "string" && parsed[key]) return parsed[key];
    }
  } catch {
    // Plain-text secret files are valid too.
  }
  return raw;
}

function ownerIdFromFile(file: string) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { user_id?: unknown };
  if (typeof parsed.user_id !== "string" && typeof parsed.user_id !== "number") throw new Error("Telegram owner 文件缺少 user_id");
  return String(parsed.user_id);
}

export function loadTelegramConfig(): TelegramConfig {
  const data = path.resolve(process.env.NBA2K_DATA ?? path.join(process.cwd(), "data", "nba2k"));
  const secrets = path.resolve(process.env.NBA2K_SECRETS ?? path.join(data, "secrets"));
  const tokenFile = process.env.NBA2K_TELEGRAM_TOKEN_FILE ?? path.join(secrets, "telegram-token.json");
  const ownerFile = process.env.NBA2K_OWNER_FILE ?? path.join(secrets, "telegram-owner.json");
  const token = process.env.NBA2K_TELEGRAM_TOKEN ?? (fs.existsSync(tokenFile) ? secretValue(tokenFile) : "");
  const ownerId = process.env.NBA2K_TELEGRAM_OWNER_ID ?? (fs.existsSync(ownerFile) ? ownerIdFromFile(ownerFile) : "");
  if (!token) throw new Error(`缺少 Telegram bot token，请设置 NBA2K_TELEGRAM_TOKEN 或创建 ${tokenFile}`);
  if (!ownerId) throw new Error(`缺少 Telegram owner id，请设置 NBA2K_TELEGRAM_OWNER_ID 或创建 ${ownerFile}`);
  return {
    token,
    ownerId,
    statePath: process.env.NBA2K_TELEGRAM_STATE_PATH ?? path.join(data, "telegram-state.json"),
    modelKeyFile: process.env.NBA2K_MODEL_KEY_FILE ?? path.join(secrets, "magpie.json"),
    modelBaseUrl: process.env.NBA2K_MODEL_BASE_URL,
    modelName: process.env.NBA2K_MODEL_NAME,
    pollingTimeout: Math.max(5, Number(process.env.NBA2K_TELEGRAM_POLL_TIMEOUT ?? 25)),
  };
}

interface BotOptions {
  game?: TelegramGame;
  fetchImpl?: typeof fetch;
  render?: (card: BroadcastCard) => Buffer | Promise<Buffer>;
}

class TelegramApi {
  constructor(private readonly token: string, private readonly request: typeof fetch) {}

  async call<T>(method: string, payload: Record<string, unknown> | FormData, timeoutMs = 35_000): Promise<T> {
    const response = await this.request(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      ...(payload instanceof FormData ? { body: payload } : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Telegram ${method} HTTP ${response.status}`);
    const body = await response.json() as { ok?: boolean; result?: T };
    if (!body.ok) throw new Error(`Telegram ${method} 失败`);
    return body.result as T;
  }

  async photo(chatId: number, png: Buffer, caption: string, markup: object, edit?: number): Promise<TelegramMessage> {
    const data = new FormData();
    data.set("chat_id", String(chatId));
    data.set("reply_markup", JSON.stringify(markup));
    if (edit) {
      data.set("message_id", String(edit));
      data.set("media", JSON.stringify({ type: "photo", media: "attach://card", caption }));
    } else {
      data.set("caption", caption);
    }
    data.set(edit ? "card" : "photo", new Blob([new Uint8Array(png)], { type: "image/png" }), "gm.png");
    if (!edit) return this.call<TelegramMessage>("sendPhoto", data);
    return this.call<TelegramMessage>("editMessageMedia", data)
      .catch(() => this.photo(chatId, png, caption, markup));
  }
}

const captionLimit = 1024;
const messageLimit = 4096;

// The callback contains only ASCII. Neither label length nor any action data
// (save IDs, names, offer contents) affects its encoded byte length.
function keyboard(rows: View["rows"]) {
  const actions = new Map<string, Action>();
  const token = randomBytes(9).toString("base64url");
  const inline_keyboard = rows.map((row) => row.map(([text, action]) => {
    const id = `${token}.${actions.size.toString(36)}`;
    actions.set(id, action);
    return { text, callback_data: id };
  }));
  return { markup: { inline_keyboard }, actions };
}

// Count UTF-16 conservatively and never split a supplementary character.
function splitPage(text: string, limit: number) {
  if (text.length <= limit) return [text, ""];
  const paragraph = text.lastIndexOf("\n", limit);
  if (paragraph > 0) return [text.slice(0, paragraph), text.slice(paragraph + 1).trimStart()];
  const sentence = text.lastIndexOf("。", limit - 1) + 1;
  let end = sentence > limit / 2 ? sentence : limit;
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return [text.slice(0, end), text.slice(end)];
}

function chunks(text: string) {
  const pages: string[] = [];
  while (text) {
    const [page, rest] = splitPage(text, messageLimit);
    pages.push(page);
    text = rest;
  }
  return pages;
}

function plainText(text: string) {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .trim();
}

function lobby(): View {
  const teams = Object.keys(TEAM_NAMES);
  const rows: View["rows"] = [];
  for (let i = 0; i < teams.length; i += 3) {
    rows.push(teams.slice(i, i + 3).map((team) => [`${team} ${TEAM_NAMES[team]}`, { kind: "new", team }]));
  }
  return { text: "选择执教球队，接手阵容与合同。老板会按球队实力定下赛季目标。", rows };
}

const commands: Record<string, ReadQuery> = {
  "/start": "status", "/nba": "status", "/status": "status", "/roster": "roster", "/nba_roster": "roster",
  "/nba_trade": "market", "/nba_picks": "picks", "/nba_cap": "cap", "/nba_events": "events", "/god": "god", "/nba_god": "god",
};

export class TelegramBot {
  private readonly api: TelegramApi;
  private readonly game: TelegramGame;
  private readonly assistant: TelegramAssistant;
  private readonly render: NonNullable<BotOptions["render"]>;
  private panel?: Panel;
  private stopping = false;

  constructor(private readonly config: TelegramConfig, options: BotOptions = {}) {
    this.api = new TelegramApi(config.token, options.fetchImpl ?? fetch);
    this.game = options.game ?? new TelegramGame({ statePath: config.statePath });
    this.assistant = new TelegramAssistant({ baseUrl: config.modelBaseUrl, model: config.modelName, keyFile: config.modelKeyFile, fetchImpl: options.fetchImpl });
    this.render = options.render ?? (async (card) => (await import("./cards")).renderCard(card));
  }

  stop() {
    this.stopping = true;
  }

  async run() {
    await this.api.call("deleteWebhook", { drop_pending_updates: false });
    await this.api.call("setMyCommands", {
      commands: [
        { command: "nba", description: "打开 NBA2K GM 游戏" },
        { command: "new", description: "新开一支球队" },
        { command: "status", description: "查看当前盘面" },
        { command: "roster", description: "查看阵容" },
        { command: "advance", description: "推进比赛" },
        { command: "god", description: "上帝模式与撤销" },
        { command: "help", description: "查看自然语言玩法" },
      ],
    });
    let offset = 0;
    console.log(`[telegram] polling started (owner=${this.config.ownerId.slice(0, 3)}***)`);
    while (!this.stopping) {
      try {
        const updates = await this.api.call<TelegramUpdate[]>("getUpdates", {
          offset,
          timeout: this.config.pollingTimeout,
          allowed_updates: ["message", "callback_query"],
        }, (this.config.pollingTimeout + 10) * 1000);
        for (const update of updates ?? []) {
          offset = Math.max(offset, update.update_id + 1);
          await this.handleUpdate(update);
        }
      } catch (error) {
        if (this.stopping) break;
        console.error(`[telegram] polling failed: ${error instanceof Error ? error.message : "unknown"}`);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }

  private authorised(userId: number | undefined, chat: TelegramChat | undefined) {
    return Boolean(userId && chat && chat.type === "private" && String(userId) === this.config.ownerId && String(chat.id) === this.config.ownerId);
  }

  async handleUpdate(update: TelegramUpdate) {
    const query = update.callback_query;
    const message = query ? query.message : update.message;
    const sender = query ? query.from.id : message?.from?.id;
    if (!message || !this.authorised(sender, message.chat) || (!query && !message.text)) {
      console.warn(`[telegram] ignored update=${update.update_id} chatType=${message?.chat?.type ?? "none"} senderMatch=${String(sender ?? "") === this.config.ownerId} hasText=${Boolean(query || message?.text)}`);
      return;
    }
    if (!this.game.shouldProcessUpdate(update.update_id)) {
      console.warn(`[telegram] skipped stale update=${update.update_id}`);
      return;
    }
    // Persist the offset before gameplay. Delivery retries may redraw a panel, never replay the move.
    this.game.markUpdateProcessed(update.update_id);
    const previous = this.panel;
    this.panel = undefined;
    let next: View;
    let edit: Panel | undefined;
    try {
      if (query) {
        const current = previous?.messageId === message.message_id && previous.saveId === this.game.currentSaveId();
        const action = current ? previous.actions.get(query.data ?? "") : undefined;
        await this.api.call("answerCallbackQuery", {
          callback_query_id: query.id, ...(!action && { text: "按钮已过期，已刷新当前进度。" }),
        }, 4000).catch(() => undefined);
        if (action) edit = previous;
        next = action ? await this.act(action) : this.current();
      } else {
        next = await this.message(message.text!.trim());
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "操作失败，请重新选择。";
      next = detail(reason, [[read("阵容", "roster"), read("交易谈判", "market")]]);
    }
    await this.deliver(message.chat.id, next, edit);
  }

  private current() {
    return this.game.currentSaveId() ? home(this.game.snapshot()) : lobby();
  }

  private async act(action: Action): Promise<Screen> {
    if (action.kind !== "new") return this.game.play(action);
    const s = await this.game.createSave(action.team);
    return home(s, `你已接手${s.team.city}${s.team.name}。点「副总建议」看补强方向，或直接说「我要重建」。`);
  }

  private async message(raw: string): Promise<View> {
    const text = raw.replace(/^(\/\w+)@\w+/, "$1");
    const [command, arg, team] = text.split(/\s+/);
    const name = command.toLowerCase();
    if (name === "/new" || (name === "/nba" && arg?.toLowerCase() === "new")) {
      const abbr = name === "/new" ? arg : team;
      return abbr ? this.act({ kind: "new", team: abbr }) : lobby();
    }
    const open = text.match(/^(?:新开|开档|开|开始)\s*(?:一档|一个)?\s*(.+?)(?:档)?[！。]?$/);
    if (open && Object.entries(TEAM_NAMES).some(([code, name]) => open[1].toUpperCase() === code || open[1] === name)) {
      return this.act({ kind: "new", team: open[1] });
    }
    if (name === "/help" || text === "帮助") return detail(helpText(), []);
    if (!this.game.currentSaveId()) return lobby();
    if (commands[name]) return this.game.play({ kind: "read", query: commands[name] });
    if (name === "/advance" || name === "/nba_advance") return this.game.play({ kind: "advance", scope: "AUTO" });
    const snapshot = this.game.snapshot();
    return this.game.play(await this.assistant.interpret(text, snapshot), snapshot);
  }

  private async deliver(chatId: number, view: View, edit?: Panel) {
    const { actions, markup } = keyboard(view.rows);
    const saveId = this.game.currentSaveId();
    const text = plainText(view.text) || "请选择下一步。";
    let remaining = text;
    if (view.highlight) {
      try {
        const frame = await this.render(view.highlight);
        await this.api.photo(chatId, frame, "", { inline_keyboard: [] }, edit?.messageId);
        edit = undefined;
      } catch {
        // The championship panel still carries the scoring recap and all gameplay actions.
        console.warn("[telegram] 决胜战图片不可用，继续发送赛季颁奖");
      }
    }
    if (view.card) {
      try {
        const png = await this.render(view.card);
        const [caption, more] = splitPage(view.caption?.trim() || text, captionLimit);
        const keys = more ? { inline_keyboard: [] } : markup;
        const message = await this.api.photo(chatId, png, caption, keys, edit?.messageId);
        if (!more) {
          this.panel = { messageId: message.message_id, photo: true, actions, saveId };
          return;
        }
        remaining = more;
        edit = undefined;
      } catch {
        // All interactive screens include a playable text version for offline fonts or failed uploads.
        console.warn("[telegram] 卡片不可用，切换为文字");
      }
    }
    const pages = chunks(remaining);
    for (const page of pages.slice(0, -1)) await this.api.call("sendMessage", { chat_id: chatId, text: page });
    const payload = { chat_id: chatId, text: pages.at(-1), reply_markup: markup };
    const send = () => this.api.call<TelegramMessage>("sendMessage", payload);
    const message = edit && !edit.photo && pages.length === 1
      ? await this.api.call<TelegramMessage>("editMessageText", { ...payload, message_id: edit.messageId }).catch(send)
      : await send();
    this.panel = { messageId: message.message_id, photo: false, actions, saveId };
  }
}
