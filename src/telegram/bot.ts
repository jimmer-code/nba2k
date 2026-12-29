import fs from "node:fs";
import path from "node:path";
import { TelegramAssistant } from "./assistant";
import { helpText, TelegramGame, type TelegramSnapshot } from "./game";
import { type TelegramIntent } from "./intent";

type Button = [string, string];
type Keyboard = Button[][];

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

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

interface TelegramConfig {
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

class TelegramApi {
  private readonly baseUrl: string;

  constructor(private readonly token: string) {
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  async call<T>(method: string, payload: Record<string, unknown> = {}, timeoutMs = 35_000): Promise<T> {
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Telegram API ${method} 返回 HTTP ${response.status}`);
    const body = await response.json() as { ok?: boolean; description?: string; result?: T };
    if (!body.ok) throw new Error(`Telegram API ${method} 失败：${body.description ?? "unknown"}`);
    return body.result as T;
  }

  sendMessage(chatId: number, text: string, keyboard?: Keyboard) {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      ...(keyboard?.length ? { reply_markup: { inline_keyboard: keyboard.map((row) => row.map(([label, data]) => ({ text: label, callback_data: data }))) } } : {}),
    });
  }
}

function chunks(text: string, limit = 3800) {
  const result: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length <= limit) {
      current = next;
      continue;
    }
    if (current) result.push(current);
    if (line.length <= limit) current = line;
    else {
      for (let i = 0; i < line.length; i += limit) result.push(line.slice(i, i + limit));
      current = "";
    }
  }
  if (current || !result.length) result.push(current);
  return result;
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

export class TelegramBot {
  private readonly api: TelegramApi;
  private readonly game: TelegramGame;
  private readonly assistant: TelegramAssistant;
  private stopping = false;

  constructor(private readonly config: TelegramConfig) {
    this.api = new TelegramApi(config.token);
    this.game = new TelegramGame({ statePath: config.statePath });
    this.assistant = new TelegramAssistant({ baseUrl: config.modelBaseUrl, model: config.modelName, keyFile: config.modelKeyFile });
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
        { command: "god", description: "查看上帝模式" },
        { command: "help", description: "查看自然语言玩法" },
      ],
    });
    let offset = 0;
    while (!this.stopping) {
      try {
        const updates = await this.api.call<TelegramUpdate[]>("getUpdates", {
          offset,
          timeout: this.config.pollingTimeout,
          allowed_updates: ["message", "callback_query"],
        }, (this.config.pollingTimeout + 10) * 1000);
        for (const update of updates ?? []) {
          if (!this.game.shouldProcessUpdate(update.update_id)) continue;
          // Mark before dispatch. After a restart this gives the standalone
          // bot at-most-once transport semantics; the user can resend a
          // message if the process dies while handling it.
          this.game.markUpdateProcessed(update.update_id);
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

  private async handleUpdate(update: TelegramUpdate) {
    try {
      await this.handleUpdateUnsafe(update);
    } catch (error) {
      const chat = update.message?.chat ?? update.callback_query?.message?.chat;
      const userId = update.message?.from?.id ?? update.callback_query?.from.id;
      if (chat && this.authorised(userId, chat)) {
        try { await this.send(chat.id, errorMessage(error), await this.currentKeyboard()); } catch { /* Telegram transport will retry later */ }
      }
    }
  }

  private async handleUpdateUnsafe(update: TelegramUpdate) {
    if (update.callback_query) {
      const query = update.callback_query;
      if (!this.authorised(query.from.id, query.message?.chat)) return;
      await this.api.call("answerCallbackQuery", { callback_query_id: query.id });
      await this.handleCallback(query);
      return;
    }
    const message = update.message;
    if (!message || !this.authorised(message.from?.id, message.chat) || !message.text) return;
    await this.handleMessage(message.chat.id, message.text.trim());
  }

  private menu(snapshot?: TelegramSnapshot): Keyboard {
    const rows: Keyboard = [
      [["状态", "menu:status"], ["阵容", "menu:roster"]],
      [["继续", "menu:advance"], ["薪资", "menu:cap"]],
      [["选秀权", "menu:picks"], ["事件", "menu:events"]],
      [["自由市场", "menu:free_agents"], ["新秀", "menu:prospects"]],
      [[snapshot?.godMode ? "关闭上帝模式" : "开启上帝模式", snapshot?.godMode ? "menu:god_disable" : "menu:god_enable"]],
    ];
    return rows;
  }

  private teamKeyboard(): Keyboard {
    const teams = [
      "ATL", "BOS", "BKN", "CHA", "CHI", "CLE", "DAL", "DEN", "DET", "GSW", "HOU", "IND", "LAC", "LAL", "MEM",
      "MIA", "MIL", "MIN", "NOP", "NYK", "OKC", "ORL", "PHI", "PHX", "POR", "SAC", "SAS", "TOR", "UTA", "WAS",
    ];
    const rows: Keyboard = [];
    for (let i = 0; i < teams.length; i += 5) rows.push(teams.slice(i, i + 5).map((team) => [team, `new:${team}`]));
    return rows;
  }

  private async send(chatId: number, text: string, keyboard?: Keyboard) {
    const pages = chunks(plainText(text));
    for (let i = 0; i < pages.length; i++) await this.api.sendMessage(chatId, pages[i], i === pages.length - 1 ? keyboard : undefined);
  }

  private async sendHome(chatId: number) {
    const saveId = this.game.currentSaveId();
    if (!saveId) {
      await this.send(chatId, "NBA2K GM\n\n选择一支球队开档，之后直接用自然语言玩。也可以发“开湖人档”。", this.teamKeyboard());
      return;
    }
    try {
      const snapshot = await this.game.snapshot(saveId);
      await this.send(chatId, this.game.statusText(snapshot), this.menu(snapshot));
    } catch (error) {
      this.game.clearSavePointer();
      await this.send(chatId, `当前存档已损坏，已回到开档大厅。${errorMessage(error)}`, this.teamKeyboard());
    }
  }

  private async currentKeyboard(): Promise<Keyboard> {
    const saveId = this.game.currentSaveId();
    if (!saveId) return this.teamKeyboard();
    try { return this.menu(await this.game.snapshot(saveId)); }
    catch { this.game.clearSavePointer(); return this.teamKeyboard(); }
  }

  private async handleCallback(query: TelegramCallbackQuery) {
    const data = query.data ?? "";
    const chatId = query.message!.chat.id;
    if (data.startsWith("new:")) {
      try {
        const snapshot = await this.game.createSave(data.slice(4));
        await this.send(chatId, `已开 ${snapshot.team.city}${snapshot.team.name}。\n\n${this.game.statusText(snapshot)}`, this.menu(snapshot));
      } catch (error) {
        await this.send(chatId, errorMessage(error));
      }
      return;
    }
    if (data === "menu:god_enable" || data === "menu:god_disable") {
      await this.dispatch(chatId, { kind: "god", action: data.endsWith("enable") ? "enable" : "disable" });
      return;
    }
    if (data.startsWith("menu:")) {
      const queryName = data.slice(5);
      if (queryName === "advance") await this.dispatch(chatId, { kind: "advance", scope: "AUTO" });
      else if (queryName === "god") await this.dispatch(chatId, { kind: "read", query: "status" });
      else await this.dispatch(chatId, { kind: "read", query: queryName as "status" | "roster" | "cap" | "picks" | "events" | "free_agents" | "prospects" | "report" });
    }
  }

  private slashIntent(text: string): TelegramIntent | null {
    const [command] = text.split(/\s+/, 1);
    const lower = command.toLowerCase();
    if (lower === "/status") return { kind: "read", query: "status" };
    if (lower === "/roster" || lower === "/nba_roster") return { kind: "read", query: "roster" };
    if (lower === "/nba_trade") return { kind: "read", query: "status" };
    if (lower === "/nba_picks") return { kind: "read", query: "picks" };
    if (lower === "/nba_cap") return { kind: "read", query: "cap" };
    if (lower === "/nba_events") return { kind: "read", query: "events" };
    if (lower === "/advance" || lower === "/nba_advance") return { kind: "advance", scope: "AUTO" };
    if (lower === "/god" || lower === "/nba_god") return { kind: "read", query: "status" };
    if (lower === "/help") return { kind: "read", query: "status" };
    return null;
  }

  private teamFromText(text: string) {
    const match = text.match(/(?:新?开|开档|开始)\s*(?:一档|一个)?\s*([A-Za-z]{3}|[\u4e00-\u9fff]{2,8})/i);
    return match?.[1];
  }

  private async handleMessage(chatId: number, rawText: string) {
    const text = rawText.replace(/@\w+$/, "").trim();
    const command = text.split(/\s+/, 1)[0].toLowerCase();
    if (command === "/nba") {
      const parts = text.split(/\s+/);
      if (parts[1]?.toLowerCase() === "new" && parts[2]) {
        try {
          const snapshot = await this.game.createSave(parts[2]);
          await this.send(chatId, `已开 ${snapshot.team.city}${snapshot.team.name}。\n\n${this.game.statusText(snapshot)}`, this.menu(snapshot));
        } catch (error) {
          await this.send(chatId, errorMessage(error));
        }
      } else await this.sendHome(chatId);
      return;
    }
    if (command === "/new") {
      if (!text.split(/\s+/)[1]) return this.send(chatId, "请写球队，例如 /new LAL。", this.teamKeyboard());
      try {
        const snapshot = await this.game.createSave(text.split(/\s+/)[1]);
        await this.send(chatId, `已开 ${snapshot.team.city}${snapshot.team.name}。\n\n${this.game.statusText(snapshot)}`, this.menu(snapshot));
      } catch (error) {
        await this.send(chatId, errorMessage(error));
      }
      return;
    }
    if (command === "/help") {
      await this.send(chatId, helpText(), await this.currentKeyboard());
      return;
    }
    if (!this.game.currentSaveId()) {
      const team = this.teamFromText(text);
      if (team) {
        try {
          const snapshot = await this.game.createSave(team);
          await this.send(chatId, `已开 ${snapshot.team.city}${snapshot.team.name}。\n\n${this.game.statusText(snapshot)}`, this.menu(snapshot));
        } catch (error) {
          await this.send(chatId, errorMessage(error));
        }
      } else await this.sendHome(chatId);
      return;
    }
    const intent = this.slashIntent(text);
    if (intent) {
      if (command === "/help") await this.send(chatId, helpText(), await this.currentKeyboard());
      else await this.dispatch(chatId, intent);
      return;
    }
    try {
      const snapshot = await this.game.snapshot();
      const intentFromModel = await this.assistant.interpret(text, snapshot);
      await this.dispatch(chatId, intentFromModel, snapshot.saveId);
    } catch (error) {
      await this.send(chatId, errorMessage(error), await this.currentKeyboard());
    }
  }

  private async dispatch(chatId: number, intent: TelegramIntent, saveId?: string) {
    try {
      const text = await this.game.dispatch(intent, saveId);
      await this.send(chatId, text, await this.currentKeyboard());
    } catch (error) {
      await this.send(chatId, errorMessage(error), await this.currentKeyboard());
    }
  }
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  return "这次操作没有完成，请再说一次。";
}

export type { TelegramConfig };
