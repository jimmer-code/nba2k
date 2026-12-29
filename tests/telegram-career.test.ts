import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CBA } from "@/domain/salary";
import { TelegramBot } from "@/telegram/bot";
import { TelegramGame } from "@/telegram/game";
import type { BroadcastCard } from "@/telegram/cards";
import { renderCard } from "@/telegram/cards";
import type { Button, Screen } from "@/telegram/screens";

interface Key {
  text: string;
  callback_data: string;
}

const chat = { type: "private", id: 42 };
const from = { id: 42 };
const success = (result: unknown) => Response.json({ ok: true, result });
const packets: { method: string; text: string; keys: Key[] }[] = [];

// Assert outside the transport callback. A failed upload may be caught by the
// real bot and retried as text, which would otherwise hide a boundary failure.
afterEach(() => {
  for (const packet of packets.splice(0)) {
    const photo = packet.method === "sendPhoto" || packet.method === "editMessageMedia";
    expect(packet.text.length).toBeLessThanOrEqual(photo ? 1024 : 4096);
    expect(packet.text).toBe(Buffer.from(packet.text).toString("utf8"));
    const ids = packet.keys.map((key) => key.callback_data);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(Buffer.byteLength(id, "utf8")).toBeGreaterThan(0);
      expect(Buffer.byteLength(id, "utf8")).toBeLessThanOrEqual(64);
    }
  }
});

/** Exercise the production update and multipart paths. Only the network boundary is simulated. */
class PrivateChat {
  readonly game = new TelegramGame({
    statePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gm-chat-")), "state.json"), seed: 42,
  });
  update = 0;
  messageId = 0;
  text = "";
  keys: Key[] = [];
  png?: Buffer;
  card?: BroadcastCard;
  readonly methods: string[] = [];
  readonly trace: string[] = [];
  fail = new Set<string>();
  readonly bot: TelegramBot;

  constructor(brokenRenderer = false) {
    this.bot = new TelegramBot({
      ownerId: "42", token: "offline", pollingTimeout: 5, statePath: this.game.statePath,
      modelKeyFile: this.game.statePath + ".missing",
    }, {
      game: this.game,
      render: (card) => {
        this.card = card;
        if (brokenRenderer) throw new Error("renderer unavailable");
        return renderCard(card);
      },
      fetchImpl: async (url, init) => {
        const method = String(url).split("/").at(-1)!;
        this.methods.push(method);
        if (this.fail.has(method)) return new Response("", { status: 400 });
        if (method === "answerCallbackQuery") return success(true);
        const body = init?.body;
        this.png = undefined;
        let id: number;
        if (body instanceof FormData) {
          const media = JSON.parse(String(body.get("media") ?? "null"));
          const file = body.get(media ? media.media.replace("attach://", "") : "photo") as Blob;
          expect(file.type).toBe("image/png");
          this.png = Buffer.from(await file.arrayBuffer());
          this.text = media?.caption ?? String(body.get("caption"));
          this.keys = JSON.parse(String(body.get("reply_markup"))).inline_keyboard.flat();
          id = Number(body.get("message_id"));
        } else {
          const payload = JSON.parse(String(body));
          this.text = payload.text;
          this.keys = payload.reply_markup?.inline_keyboard.flat() ?? [];
          id = payload.message_id;
        }
        packets.push({ method, text: this.text, keys: this.keys });
        if (method.startsWith("edit")) expect(id).toEqual(this.messageId);
        this.messageId = id || this.messageId + 1;
        return success({ message_id: this.messageId, chat });
      },
    });
  }

  async send(text: string) {
    await this.bot.handleUpdate({ update_id: ++this.update, message: { message_id: this.update, chat, from, text } });
    this.trace.push(text + " → " + this.text.split("\n")[0]);
  }

  key(label: RegExp) {
    const key = this.keys.find((key) => label.test(key.text));
    if (!key) throw new Error(`找不到 ${label}\n${this.text}\n${this.keys.map((k) => k.text).join(" / ")}`);
    return key;
  }

  async click(label: RegExp | Key) {
    const key = label instanceof RegExp ? this.key(label) : label;
    const message = { message_id: this.messageId, chat };
    await this.bot.handleUpdate({ update_id: ++this.update, callback_query: {
      id: String(this.update), from, message, data: key.callback_data,
    } });
    this.trace.push(key.text + " → " + this.text.split("\n")[0]);
  }

  capture(name: string) {
    expect(this.png?.subarray(1, 4).toString()).toBe("PNG");
    expect(this.png!.readUInt32BE(16)).toBe(1080);
    const reports = process.env.NBA2K_VISUAL_DIR;
    if (reports) {
      fs.mkdirSync(reports, { recursive: true });
      fs.writeFileSync(path.join(reports, name + ".png"), this.png!);
    }
  }
}

it("uses bounded opaque callbacks with long UTF-8 IDs, pagers and concurrent negotiation actions", async () => {
  const bot = new PrivateChat();
  const saveId = "雷霆🏀-".repeat(120);
  vi.spyOn(bot.game, "currentSaveId").mockReturnValue(saveId);
  const play = vi.spyOn(bot.game, "play");
  for (const length of [1, 63, 64, 65, 512, 2048]) {
    const id = saveId + "x".repeat(length);
    const name = "阿德托昆博 Antetokounmpo 🏀".repeat(length);
    const rows: Button[][] = [
      [[name, { kind: "player", player: id, page: length }]],
      [["上一页", { kind: "read", query: "roster", page: length - 1 }], ["下一页", { kind: "read", query: "market", page: length + 1 }]],
    ];
    for (let i = 0; i < 24; i++) {
      const bid = id + i;
      rows.push([
        [`报价 ${i}`, { kind: "negotiation", id: bid, action: "view" }],
        ["还价", { kind: "counter", id: bid, deal: { partner: "SAS", give: [{ kind: "PLAYER", id }], receive: [{ kind: "PICK", id: bid }] } }],
      ]);
    }
    play.mockReturnValue({ text: "谈判桌", rows });
    await bot.send("/status");
    const ids = bot.keys.map((key) => key.callback_data);
    expect(ids).toHaveLength(51);
    expect(ids.every((key) => /^[\w-]{12}\.[0-9a-z]+$/.test(key))).toBe(true);
    await bot.click(bot.keys.at(-1)!);
    expect(play).toHaveBeenLastCalledWith(rows.at(-1)![1][1]);
    expect(bot.keys.every((key) => !ids.includes(key.callback_data))).toBe(true);
  }
});

it("splits long media captions on both upload paths and keeps actions on the final page", async () => {
  const bot = new PrivateChat();
  await bot.send("/new OKC");
  const panel = bot.game.play({ kind: "read", query: "status" });
  const play = vi.spyOn(bot.game, "play");
  const contents = [
    "中".repeat(1023), "中".repeat(1024), "中".repeat(1025),
    "🏀".repeat(512), "赛".repeat(1023) + "🏀" + "队".repeat(4094) + "🚀收官",
    "🏀中文abc".repeat(1650), "交易完成。".repeat(512),
    "回合".repeat(460) + "\n" + "加时".repeat(3100),
  ];
  for (const edit of [false, true]) {
    for (const content of contents) {
      const screen: Screen = { ...panel, text: content, caption: edit ? content : undefined };
      play.mockReturnValue(panel);
      if (edit) await bot.send("/status");
      play.mockReturnValueOnce(screen);
      const start = packets.length;
      if (edit) await bot.click(/^阵容$/);
      else await bot.send("/status");
      const sent = packets.slice(start);
      expect(sent[0].method).toBe(edit ? "editMessageMedia" : "sendPhoto");
      expect(sent.length > 1).toBe(content.length > 1024);
      expect(sent.map((p) => p.text).join("")).toBe(content.replaceAll("\n", ""));
      expect(sent.slice(1).every((p) => p.method === "sendMessage")).toBe(true);
      expect(sent.slice(0, -1).every((p) => !p.keys.length)).toBe(true);
      expect(sent.at(-1)!.keys.length).toBeGreaterThan(0);
      await bot.click(/^阵容$/);
      expect(play).toHaveBeenLastCalledWith({ kind: "read", query: "roster", page: 0 });
    }
  }
});

it("plays a complete GM career through private messages and real Telegram button payloads", async () => {
  const bot = new PrivateChat();
  const snapshot = () => bot.game.snapshot();
  await bot.send("/new");
  expect(bot.keys).toHaveLength(30);
  const start = bot.key(/^OKC/);
  await bot.click(start);
  const initial = snapshot();
  expect(initial.team.abbr).toBe("OKC");
  expect(initial.godMode).toBe(false);
  expect(bot.text).toContain(initial.gm.goalText);
  await bot.click(start);
  expect(snapshot().saveId).toBe(initial.saveId);
  await bot.click(/^推进一周$/);
  const decision = snapshot().gm.pending!;
  expect(bot.text).toContain(decision.title);
  bot.capture("decision");
  const choice = bot.keys[0];
  const trust = snapshot().gm.trust;
  await bot.click(choice);
  expect(snapshot().gm.pending).toBeNull();
  expect(snapshot().gm.trust).not.toBe(trust);
  await bot.click(/^阵容$/);
  await bot.click(/Gilgeous-Alexander/);
  expect(bot.card).toMatchObject({ kind: "player", stage: "巅峰期", production: { label: "本赛季 · 1 场" } });
  expect(bot.text).toMatch(/场均 .*篮板 .*助攻 .*投篮 .*三分/);
  await bot.click(/返回名单/);
  await bot.click(/下一页/);
  await bot.click(/上一页/);
  await bot.send("询价 Alex Caruso");
  const tender = bot.key(/第 1 轮/);
  await bot.click(tender);
  expect(bot.text).toContain("竞价");
  await bot.click(/^再要 .*首轮/);
  expect(bot.text).toContain("拒绝了反报价");
  expect(bot.card).toMatchObject({ kind: "trade", left: { assets: [{ name: "Alex Caruso", detail: expect.stringMatching(/OVR · \d+ 岁 · 18.1M/) }] } });
  bot.capture("trade");
  await bot.click(/退回首报/);
  expect(bot.text).toContain("已同意反报价");
  const talks = bot.game.service.listTradeNegotiations(initial.saveId);
  const ready = talks.find((n) => n.status === "READY")!;
  expect(ready.history.map((turn) => turn.verdict?.accept)).toEqual([false, true]);
  const accept = bot.key(/确认成交/);
  await bot.click(accept);
  expect(bot.text).toContain("撤回竞争报价");
  const traded = snapshot().league.find((p) => p.name === "Alex Caruso")!;
  expect(traded.teamId).toBe(ready.fromTeam);
  await bot.click(accept);
  expect(snapshot().league.find((p) => p.id === traded.id)?.teamId).toBe(ready.fromTeam);

  const stories = [decision.title];
  for (let i = 0; i < 20 && snapshot().phase === "REGULAR_SEASON"; i++) {
    const s = snapshot();
    if (s.gm.pending) {
      stories.push(s.gm.pending.title);
      await bot.click(bot.keys[0]);
    } else if (s.date < `${s.season}-02-06`) {
      await bot.click(/^到截止日$/);
    } else {
      if (s.date === `${s.season}-02-06`) {
        expect(bot.text).toContain("交易截止日");
        bot.capture("team");
        await bot.send("看亚历山大");
        const stats = s.roster.find((p) => p.name.includes("Gilgeous-Alexander"))!.stats!;
        expect(stats.g).toBeGreaterThan(30);
        expect(bot.text).toContain(`场均 ${(stats.pts / stats.g).toFixed(1)} 分`);
        bot.capture("player");
        await bot.click(/^返回总控$/);
        await bot.click(/截止日谈判桌/);
        if (s.offers.length) {
          await bot.click(/来电/);
          expect(bot.text).toContain(s.offers[0].fromTeam);
          await bot.click(/拒绝报价/);
          expect(snapshot().offers).toHaveLength(s.offers.length - 1);
        } else {
          await bot.click(/返回总控/);
        }
      }
      await bot.click(/^打完常规赛$/);
    }
  }
  expect(snapshot().phase).toBe("PLAYOFFS");
  expect(snapshot().gm.pending?.title).toBe("季后赛首轮布置");
  await bot.click(/压住禁区/);
  await bot.click(/战术与轮换/);
  await bot.click(/扑外线/);
  await bot.click(/深轮换/);
  expect(snapshot().gm.tactics).toEqual({ pace: "slow", rotation: "deep", defense: "perimeter" });
  await bot.click(/^下一场$/);
  expect(bot.text).toMatch(/第四节 \d+:\d{2}/);
  expect(bot.card).toMatchObject({ kind: "clutch", stage: "首轮 G1" });
  const broadcast = bot.text.split("\n").filter((line) => line.startsWith("第四节"));
  await bot.click(/^打一轮$/);
  expect(bot.card).toMatchObject({ kind: "clutch", stage: "首轮 G7 · 抢七", series: expect.stringContaining("4 – 3") });
  bot.capture("clutch");
  const seventh = bot.png;
  await bot.send("看刚才那场数据");
  expect(bot.png).toEqual(seventh);
  await bot.click(/^全场数据$/);
  expect(bot.text).toContain("Gilgeous-Alexander");
  await bot.click(/^返回总控$/);
  await bot.click(/^对阵树$/);
  bot.capture("bracket");
  await bot.click(/返回总控/);
  for (let i = 0; i < 4 && snapshot().phase === "PLAYOFFS"; i++) await bot.click(/^打一轮$/);
  expect(snapshot().phase).toBe("DRAFT");
  expect(bot.text).toContain("总冠军");
  expect(bot.card).toMatchObject({ kind: "dynasty", season: 2027, championTeam: "HOU", championTitles: [2027], titles: [] });
  expect(bot.methods.slice(-2)).toEqual(["editMessageMedia", "sendPhoto"]);
  await bot.click(/揭晓乐透/);
  expect(bot.text).not.toContain("#1  ");
  await bot.click(/揭晓第/);
  await bot.click(/揭晓榜眼/);
  await bot.click(/揭晓状元/);
  bot.capture("lottery");
  await bot.click(/^推进到第/);
  const slot = snapshot().draft!;
  expect(slot.currentPickId).toBeDefined();
  await bot.click(/交易当前签位/);
  expect(bot.text).toMatch(/[1-6] 队出价/);
  await bot.click(/返回总控/);
  await bot.click(/顺位 · 挑人/);
  const rookie = snapshot().prospects[0];
  await bot.click(bot.keys.find((key) => key.text.includes(rookie.name))!);
  expect(bot.text).toContain(rookie.scouting!.comparison);
  bot.capture("prospect");
  await bot.click(/顺位选中他/);
  expect(bot.text).toContain(rookie.name);
  expect(snapshot().roster.some((p) => p.name === rookie.name)).toBe(true);
  const stale = bot.game.service.listTradeNegotiations(initial.saveId).filter((n) => n.userGives.some((a) => a.id === slot.currentPickId));
  expect(stale.length).toBeGreaterThan(0);
  expect(stale.every((n) => n.status === "EXPIRED")).toBe(true);
  for (let i = 0; i < 15 && snapshot().draft; i++) {
    const draft = snapshot().draft!;
    if (draft.nextPick === draft.myNextPick) await bot.send("选中 " + snapshot().prospects[0].name);
    else await bot.click(/推进到第|完成其余选秀/);
  }
  expect(snapshot().phase).toBe("FREE_AGENCY");
  const offseason = snapshot();
  const target = offseason.freeAgents.find((p) => {
    if (offseason.sheets.some((sheet) => sheet.playerId.endsWith(p.id))) return false;
    const offer = bot.game.service.previewFaOffer(offseason.saveId, p.id, 1, p.salary, null);
    return offer.accepted && !offer.restricted;
  });
  expect(target).toBeDefined();
  await bot.send(`预演 1 年 ${target!.salary}M 签下 ${target!.name}`);
  await bot.click(/^确认签约$/);
  expect(snapshot().roster.some((p) => p.id === target!.id)).toBe(true);
  for (let i = 0; i < 12 && snapshot().phase === "FREE_AGENCY"; i++) {
    const s = snapshot();
    if (s.sheets.length || s.roster.some((p) => p.option)) {
      await bot.click(/合同与选项/);
      await bot.click(/^放弃/);
    } else if (s.roster.length > CBA.maxRosterSize) {
      await bot.send("球员卡 " + s.roster.at(-1)!.name);
      await bot.click(/查看裁员成本/);
      await bot.click(/确认裁员/);
    } else {
      await bot.click(/开始新赛季/);
    }
  }
  expect(snapshot().phase, bot.text).toBe("REGULAR_SEASON");
  expect(snapshot().season).toBe(initial.season + 1);
  await bot.click(/^王朝$/);
  bot.capture("dynasty");
  const awardsFrame = bot.png;
  await bot.send("看王朝荣誉");
  expect(bot.png).toEqual(awardsFrame);
  const history = snapshot().gm.history[0];
  for (const name of [history.mvp, history.roy, history.dpoy, history.fmvp, history.champion, ...history.allNba]) {
    expect(name).not.toMatch(/未记录|未评出/);
    expect(bot.text).toContain(name);
  }
  expect(history.allNba).toHaveLength(5);
  await bot.send("/god");
  await bot.click(/^开启上帝模式$/);
  const star = snapshot().roster[0];
  const rating = () => snapshot().roster.find((p) => p.id === star.id)!.ratings.threePoint;
  const before = rating();
  const edited = before === 95 ? 90 : 95;
  await bot.send(`把${star.name}的三分调到 ${edited}`);
  expect(rating()).toBe(edited);
  await bot.send("撤销上帝操作");
  expect(rating()).toBe(before);
  await bot.send("无伤病");
  expect(snapshot().injuriesDisabled).toBe(true);
  await bot.send("关闭上帝模式");
  expect(snapshot().godMode).toBe(false);
  expect(bot.methods).toEqual(expect.arrayContaining(["sendPhoto", "editMessageMedia", "editMessageText", "answerCallbackQuery"]));
  if (process.env.NBA2K_VISUAL_DIR) console.log({ stories, broadcast, history, target: target!.name, steps: bot.trace });
});

it("keeps private actions usable on renderer, media edit and upload failures, without replaying moves", async () => {
  const bot = new PrivateChat();
  await bot.bot.handleUpdate({ update_id: 1, message: { chat: { ...chat, type: "group" }, from, message_id: 1, text: "/nba" } });
  await bot.bot.handleUpdate({ update_id: 2, message: { chat, from: { id: 5 }, message_id: 2, text: "/nba" } });
  expect(bot.methods).toHaveLength(0);
  await bot.send("开湖人档");
  expect(bot.game.snapshot().team.abbr).toBe("LAL");
  bot.fail.add("editMessageMedia");
  await bot.click(/下一场/);
  expect(bot.methods.slice(-2)).toEqual(["editMessageMedia", "sendPhoto"]);
  const decision = bot.game.snapshot().gm.pending!;
  bot.fail.add("sendPhoto");
  await bot.click(bot.keys[0]);
  expect(bot.methods.slice(-3)).toEqual(["editMessageMedia", "sendPhoto", "sendMessage"]);
  expect(bot.text).toContain(decision.title);
  const before = bot.game.snapshot();
  expect(before.gm.pending).toBeNull();
  await bot.bot.handleUpdate({ update_id: bot.update, message: { chat, from, message_id: 9, text: "推进一周" } });
  expect(bot.game.snapshot().date).toBe(before.date);
  await bot.click(/^阵容$/);
  expect(bot.keys.length).toBeGreaterThan(5);
  const offline = new PrivateChat(true);
  await offline.send("/new BOS");
  expect(offline.methods).toEqual(["sendMessage"]);
  await offline.click(/^下一场$/);
  expect(offline.text).toContain("待决");
  expect(offline.game.snapshot().gm.pending).toBeTruthy();
});

it("revalidates manual deals, including rejected legal trades, forced deals, and undo", async () => {
  const bot = new PrivateChat();
  await bot.send("/new OKC");
  const owner = () => bot.game.snapshot().league.find((p) => p.name === "Alex Caruso")?.teamId;
  const deal = "把 Alex Caruso 换成 Tobias Harris + 2027 ATL 首轮";
  await bot.send("执行交易" + deal);
  expect(bot.text).toContain("规则通过");
  expect(bot.keys.some((k) => k.text === "确认成交")).toBe(false);
  expect(owner()).toBe("OKC");
  await bot.send("强制交易" + deal);
  expect(bot.text).toContain("先开启上帝模式");
  await bot.send("开启上帝模式");
  await bot.send("预演" + deal);
  await bot.click(/强制成交/);
  expect(owner()).toBe("SAS");
  await bot.send("撤销上帝操作");
  expect(owner()).toBe("OKC");
  await bot.send("预演把 Alex Caruso + Alex Caruso 换成 Tobias Harris");
  expect(bot.text).toContain("重复");
  await bot.send("预演把 Alex Caruso 换成 Stephen Curry");
  expect(bot.text).toContain("未配平");
});
