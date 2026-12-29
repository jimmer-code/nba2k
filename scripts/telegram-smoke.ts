import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nba2k-telegram-smoke-"));
process.env.NBA2K_DATA = temp;
process.env.NBA2K_DB_PATH = path.join(temp, "game.db");
process.env.NBA2K_MIGRATIONS_PATH = path.join(root, "drizzle");
process.env.NBA2K_TELEGRAM_STATE_PATH = path.join(temp, "telegram-state.json");

(async () => {
  const { TelegramGame } = await import("../src/telegram/game");
  const game = new TelegramGame();
  const created = await game.createSave("LAL");
  if (created.team.abbr !== "LAL") throw new Error("Telegram direct gateway did not create the requested team");
  if (!game.shouldProcessUpdate(10)) throw new Error("Fresh Telegram update was incorrectly skipped");
  game.markUpdateProcessed(10);
  if (game.shouldProcessUpdate(10) || !game.shouldProcessUpdate(11)) throw new Error("Telegram update dedupe state did not persist");

  const { renderCard } = await import("../src/telegram/cards");
  const team = game.play({ kind: "read", query: "status" }, created);
  if (!team.card || team.card.kind !== "team") throw new Error("Telegram dashboard missing team card");
  const image = renderCard(team.card);
  if (image.readUInt32BE(16) !== 1080 || image.subarray(1, 4).toString() !== "PNG") {
    throw new Error("Telegram dashboard failed to render an HD PNG");
  }

  const roster = await game.dispatch({ kind: "read", query: "roster" });
  if (!roster.includes("LAL") || roster.split("\n").length < 3) throw new Error("Telegram roster view is empty");

  const enabled = await game.dispatch({ kind: "god", action: "enable" });
  if (!enabled.includes("上帝模式：开启")) throw new Error("God mode did not turn on");
  const injuries = await game.dispatch({ kind: "god", action: "injuries_on" });
  if (!injuries.includes("伤病生成：关闭")) throw new Error("God injury switch did not persist");
  const disabled = await game.dispatch({ kind: "god", action: "disable" });
  if (!disabled.includes("上帝模式：关闭")) throw new Error("God mode did not turn off");

  console.log(JSON.stringify({ ok: true, saveId: created.saveId, team: created.team.abbr, pngBytes: image.length, dataDir: temp }, null, 2));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
